#!/usr/bin/env node
// POC-12.5 跨进程恢复测试子进程：真实 SQLite Session Store + CheckpointManager + Tool Journal + Agent Engine。
import fs from 'node:fs';
import crypto from 'node:crypto';
import { openAgentSessionStore, createAgentSession, createCheckpointManager } from '../../../src/agent-engine/index.mjs';
import { createAgentEngine } from '../../../src/agent-engine/index.mjs';
import { openToolJournal } from '../../../src/execution/tool-journal.mjs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
}
const dbFile = arg('db');
const journalFile = arg('journal');
const mode = arg('mode');
const spec = JSON.parse(fs.readFileSync(arg('spec'), 'utf8'));
const fault = arg('fault');
const outFile = arg('out');
const logFile = arg('log');

function log(entry) {
  fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

const store = openAgentSessionStore({ file: dbFile });
const manager = createCheckpointManager({ store, engineBuildHash: spec.engineBuildHash });
const journal = openToolJournal({ file: journalFile });
if (!store.getSession(spec.sessionId)) {
  store.upsertSession(createAgentSession({
    sessionId: spec.sessionId, agentPrincipalId: spec.agent.principalId,
    committeeId: spec.agent.committeeId, workId: spec.task.workId ?? null,
  }));
}

let modelCalls = 0;
let toolCalls = 0;
const modelClient = {
  async generate({ requestId }) {
    modelCalls += 1;
    log({ kind: 'model_call', requestId, pid: process.pid });
    if (fault === 'after_model_dispatch') process.exit(95);
    const turnMatch = /-(\d+)$/.exec(String(requestId ?? ''));
    const turnIndex = turnMatch ? Number(turnMatch[1]) : modelCalls;
    const text = spec.modelResponses[turnIndex - 1] ?? JSON.stringify({ type: 'final', text: 'fallback' });
    return { text, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  },
};
const toolInvoker = async ({ toolId, args, toolCallId, invocationId }) => {
  toolCalls += 1;
  const invId = invocationId ?? `inv-${spec.runId}-${sha256(toolCallId).slice(0, 16)}`;
  log({ kind: 'tool_call', toolId, toolCallId, invocationId: invId, pid: process.pid });
  journal.appendEvent({ invocationId: invId, eventType: 'InvocationReceived', payload: { principalId: spec.agent.principalId, action: 'knowledge.document.read', toolId, requestFingerprint: 'fp' } });
  journal.appendEvent({ invocationId: invId, eventType: 'ExecutionStarted', payload: { principalId: spec.agent.principalId, action: 'knowledge.document.read', toolId, requestFingerprint: 'fp' } });
  if (fault === 'after_tool_started') process.exit(94);
  const result = { toolId, echo: args ?? {}, ok: true };
  journal.appendEvent({ invocationId: invId, eventType: 'ExecutionSucceeded', payload: { result } });
  if (fault === 'after_tool_journal') process.exit(98);
  return { ok: true, outcome: 'succeeded', invocationId: invId, result };
};

const toolReconcile = async ({ toolCallId, invocationId }) => {
  const invId = invocationId ?? `inv-${spec.runId}-${sha256(toolCallId).slice(0, 16)}`;
  const inv = journal.getInvocation(invId);
  log({ kind: 'reconcile', invocationId: invId, found: Boolean(inv), status: inv?.status ?? null });
  if (!inv) return { state: 'not_found', invocationId: invId };
  if (inv.status === 'succeeded') return { state: 'succeeded', invocationId: invId, result: inv.result };
  if (inv.status === 'started') return { state: 'started', invocationId: invId };
  if (inv.status === 'outcome_unknown') return { state: 'unknown', invocationId: invId };
  if (inv.status === 'failed') return { state: 'failed', invocationId: invId };
  return { state: 'denied', invocationId: invId };
};

const checkpoint = async (cp) => {
  let actionSnapshotId = null; let actionHash = null; let responseHash = null;
  if (cp.actionSnapshot && cp.actionSnapshot.action) {
    const prevTurn = store.getModelTurn(cp.actionSnapshot.requestId);
    if (prevTurn && prevTurn.state === 'dispatch_started') {
      store.upsertModelTurn({
        requestId: cp.actionSnapshot.requestId, sessionId: spec.sessionId, runId: spec.runId,
        turn: cp.actionSnapshot.turn, state: 'response_received', providerResultState: 'response_received',
        responseHash: cp.actionSnapshot.responseHash, engineBuildHash: spec.engineBuildHash,
      });
    }
    const snap = store.saveActionSnapshot({
      snapshotId: cp.actionSnapshot.snapshotId, requestId: cp.actionSnapshot.requestId,
      sessionId: spec.sessionId, runId: spec.runId, turn: cp.actionSnapshot.turn,
      action: cp.actionSnapshot.action, responseHash: cp.actionSnapshot.responseHash,
      engineBuildHash: spec.engineBuildHash,
    });
    actionSnapshotId = snap.snapshotId; actionHash = snap.actionHash; responseHash = snap.responseHash;
    cp.actionSnapshot.snapshotId = snap.snapshotId;
    store.upsertModelTurn({
      requestId: cp.actionSnapshot.requestId, sessionId: spec.sessionId, runId: spec.runId,
      turn: cp.actionSnapshot.turn, state: 'action_persisted', providerResultState: 'response_received',
      responseRef: snap.snapshotId, responseHash: snap.responseHash,
      actionSnapshotId: snap.snapshotId, actionHash: snap.actionHash,
    });
  }
  if (!actionSnapshotId && cp.actionSnapshot?.snapshotId) {
    actionSnapshotId = cp.actionSnapshot.snapshotId;
    actionHash = cp.actionSnapshot.actionHash ?? null;
    responseHash = cp.actionSnapshot.responseHash ?? null;
    const priorSnap = store.getActionSnapshotById(actionSnapshotId);
    if (priorSnap) { actionHash = priorSnap.actionHash; responseHash = priorSnap.responseHash; }
  }
  store.saveCheckpoint({
    sessionId: spec.sessionId, runId: spec.runId, turn: cp.turn, state: cp.state,
    agentPrincipalId: cp.agentPrincipalId, membershipId: cp.membershipId,
    committeeId: cp.committeeId, workId: cp.workId,
    conversationHash: cp.conversationHash, conversationSnapshot: cp.conversationSnapshot,
    completedToolCallIds: cp.completedToolCallIds, toolInvocationRefs: cp.toolInvocationRefs,
    toolCallInvocations: cp.toolCallInvocations, toolResults: cp.toolResults,
    settledModelRequestIds: cp.settledModelRequestIds, unsettledRequestIds: cp.unsettledRequestIds,
    pendingToolInvocationIds: cp.pendingToolInvocationIds,
    pendingAction: cp.pendingAction, actionSnapshotId, actionHash, responseHash,
    budgetSnapshot: cp.budgetSnapshot, deadlineAt: cp.deadlineAt,
    engineBuildHash: cp.engineBuildHash, phase: cp.phase,
  });
  if (cp.phase === 'before_model_request') {
    for (const rid of cp.unsettledRequestIds ?? []) {
      store.upsertModelTurn({ requestId: rid, sessionId: spec.sessionId, runId: spec.runId, turn: cp.turn, state: 'dispatch_started' });
    }
  }
  if (fault === 'before_model_request' && cp.phase === 'before_model_request') process.exit(97);
  if (fault === 'before_tool_call' && cp.phase === 'before_tool_call') process.exit(96);
  if (fault === 'action_persisted' && cp.phase === 'action_persisted') process.exit(99);
  if (fault === 'after_tool_result_checkpoint' && cp.phase === 'after_tool_result') process.exit(93);
};

const engine = createAgentEngine({
  modelClient, toolInvoker, toolReconcile,
  tools: (spec.tools ?? []).map((toolId) => ({ toolId })),
  limits: { maxModelRequests: 6, maxAgentTurns: 6, maxToolInvocations: 6, maxWallClockMs: 60000 },
  onEvent: (event) => {
    store.appendEvent({
      eventId: `aev-${spec.runId}-${event.sequence}-${event.eventType}-${event.at ?? ''}`,
      sessionId: spec.sessionId, runId: spec.runId, eventType: event.eventType, payload: event.payload ?? {},
    });
  },
  checkpoint,
  engineBuildHash: spec.engineBuildHash,
});

async function main() {
  let resumeFrom = null;
  if (mode === 'resume') {
    const invs = journal.listInvocations({ limit: 1000 })
      .filter((inv) => String(inv.invocationId).startsWith(`inv-${spec.runId}-`))
      .map((inv) => ({ invocationId: inv.invocationId, status: inv.status }));
    const cp = store.latestCheckpoint(spec.sessionId);
    const ledger = cp ? { settled: cp.settledModelRequestIds ?? [], dispatchStarted: [], unknownRequests: 0 } : null;
    const restored = manager.restoreSession({
      sessionId: spec.sessionId, runStatus: 'running',
      expected: { principalId: spec.agent.principalId, committeeId: spec.agent.committeeId },
      runtimeFacts: { runStatus: 'running', originalDeadlineAt: Math.max(Date.now() + 60000, cp.deadlineAt ?? 0), ledger, journal: invs },
    });
    if (!restored.canResume) {
      fs.writeFileSync(outFile, JSON.stringify({ status: 'quarantine', mode: restored.mode, reasons: restored.reasons }));
      return;
    }
    resumeFrom = restored.resumeFrom;
  }
  const result = await engine.run({
    runId: spec.runId, sessionId: spec.sessionId, task: spec.task, agent: spec.agent,
    sources: spec.sources ?? [], budget: { deadlineAt: Date.now() + 60000 },
    engineBuildHash: spec.engineBuildHash, resumeFrom,
  });
  fs.writeFileSync(outFile, JSON.stringify({
    status: result.status, text: result.text ?? null, turn: result.turn,
    modelRequests: result.modelRequests, toolInvocations: result.toolInvocations,
    modelCallsThisProcess: modelCalls, toolCallsThisProcess: toolCalls,
    errorCode: result.errorCode ?? null,
  }));
}

main().then(() => {
  try { store.close(); journal.close(); } catch { /* ignore */ }
  process.exit(0);
}).catch((error) => {
  fs.writeFileSync(outFile, JSON.stringify({ status: 'exception', error: String(error?.message ?? error), code: error?.code ?? null }));
  try { store.close(); journal.close(); } catch { /* ignore */ }
  process.exit(1);
});
