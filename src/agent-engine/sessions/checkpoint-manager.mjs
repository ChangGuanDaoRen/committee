// Checkpoint Manager（POC-12.5）：真实恢复资格校验。
//
// 规则：
//   - Engine Build Hash 必须由 Host 注入；缺失不开放 Resume；
//   - Checkpoint Deadline 必须合法且未过期；外部不能延长；
//   - Conversation Snapshot 必须与 Hash 一致；Pending Action 必须与 Hash 一致；
//   - 模型已派发未结算 / Tool 待定 / UNKNOWN / 终态 / 身份不一致 → Quarantine；
//   - 恢复必须核对 Runtime / Usage Ledger / Tool Journal / Context 实时事实；
//   - 只有全部通过才返回 resumeFrom，由 Agent Loop 真正继续执行。
import crypto from 'node:crypto';
import { canonicalJson } from '../contracts/canonical-json.mjs';
import { AGENT_SESSION_SCHEMA_VERSION } from './agent-session-store.mjs';
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

export function createCheckpointManager({ store, engineBuildHash = null, now = () => Date.now() } = {}) {
  if (!store) throw new AgentEngineError('CheckpointManager 需要 Session Store', { code: ENGINE_ERROR.CHECKPOINT_INVALID });

  function loadCheckpoint(sessionId, checkpointId = null) {
    return checkpointId ? store.getCheckpoint(checkpointId) : store.latestCheckpoint(sessionId);
  }

  function validateCheckpoint(checkpoint, {
    runStatus = null, conversationHash = null, manifestHash = null, deadlineAt = null,
    engineBuild = engineBuildHash, runtimeFacts = null, expected = {},
  } = {}) {
    const reasons = [];
    if (!checkpoint) return { ok: false, reasons: ['NO_CHECKPOINT'] };
    if (!engineBuild) reasons.push('ENGINE_BUILD_HASH_MISSING');
    if (checkpoint.schemaVersion < 3 || checkpoint.schemaVersion > AGENT_SESSION_SCHEMA_VERSION) reasons.push('CHECKPOINT_SCHEMA_UNSUPPORTED');
    if (!checkpoint.engineBuildHash) reasons.push('CHECKPOINT_ENGINE_BUILD_MISSING');
    else if (engineBuild && checkpoint.engineBuildHash !== engineBuild) reasons.push('ENGINE_BUILD_MISMATCH');

    // ---- Parent Runtime 事实（调用者不可伪造）----
    if (runtimeFacts) {
      if (runtimeFacts.runMissing) reasons.push('RUN_NOT_FOUND');
      if (runtimeFacts.sessionRunMismatch) reasons.push('SESSION_RUN_MISMATCH');
      if (runtimeFacts.ledgerUnavailable) reasons.push('LEDGER_UNAVAILABLE');
      if (runtimeFacts.journalUnavailable) reasons.push('TOOL_JOURNAL_UNAVAILABLE');
      if (runtimeFacts.contextUnavailable) reasons.push('CONTEXT_AUTHORITY_UNAVAILABLE');
      if (runtimeFacts.contextOk === false) reasons.push('CONTEXT_AUTHORITY_CHANGED');
      if (runtimeFacts.contextManifestHash && checkpoint.contextManifestHash
        && runtimeFacts.contextManifestHash !== checkpoint.contextManifestHash) reasons.push('CONTEXT_MANIFEST_MISMATCH');
      if (runtimeFacts.contextEngineBuildHash && checkpoint.engineBuildHash
        && runtimeFacts.contextEngineBuildHash !== checkpoint.engineBuildHash) reasons.push('ENGINE_BUILD_MISMATCH');
      if (runtimeFacts.runStatus === 'outcome_unknown' && !reasons.includes('RUN_OUTCOME_UNKNOWN')) reasons.push('RUN_OUTCOME_UNKNOWN');
      if (['cancelled', 'completed', 'failed'].includes(runtimeFacts.runStatus)) {
        const code = `RUN_${String(runtimeFacts.runStatus).toUpperCase()}`;
        if (!reasons.includes(code)) reasons.push(code);
      }
      const rawOriginal = runtimeFacts.originalDeadlineAt;
      const originalValid = runtimeFacts.originalDeadlineUnavailable !== true
        && rawOriginal !== null && rawOriginal !== undefined && rawOriginal !== ''
        && Number.isFinite(Number(rawOriginal)) && Number(rawOriginal) > 0;
      if (!originalValid) reasons.push('ORIGINAL_RUN_DEADLINE_UNAVAILABLE');
      if (originalValid && Number.isFinite(checkpoint.deadlineAt)
        && checkpoint.deadlineAt > Number(rawOriginal) + 5000) reasons.push('DEADLINE_EXTENDED');
    }

    // 身份 / 业务关系绑定
    if (expected.sessionId && checkpoint.sessionId !== expected.sessionId) reasons.push('SESSION_ID_MISMATCH');
    if (expected.runId && checkpoint.runId !== expected.runId) reasons.push('RUN_ID_MISMATCH');
    if (expected.principalId && checkpoint.agentPrincipalId && checkpoint.agentPrincipalId !== expected.principalId) reasons.push('PRINCIPAL_MISMATCH');
    if (expected.committeeId && checkpoint.committeeId && checkpoint.committeeId !== expected.committeeId) reasons.push('COMMITTEE_MISMATCH');
    if (expected.membershipId && checkpoint.membershipId && checkpoint.membershipId !== expected.membershipId) reasons.push('MEMBERSHIP_MISMATCH');
    if (expected.workId && checkpoint.workId && checkpoint.workId !== expected.workId) reasons.push('WORK_ID_MISMATCH');
    if (expected.manifestId && checkpoint.contextManifestId && checkpoint.contextManifestId !== expected.manifestId) reasons.push('CONTEXT_MANIFEST_ID_MISMATCH');

    // Snapshot / Action Hash 完整性（POC-12.9：内容与 Hash 缺一不可，Hash 格式必须合法）
    const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
    if (checkpoint.conversationSnapshot !== null && checkpoint.conversationSnapshot !== undefined) {
      const actual = sha256(JSON.stringify(checkpoint.conversationSnapshot));
      if (!checkpoint.snapshotHash) reasons.push('SNAPSHOT_HASH_MISSING');
      else if (!isSha(checkpoint.snapshotHash)) reasons.push('SNAPSHOT_HASH_INVALID');
      else if (checkpoint.snapshotHash !== actual) reasons.push('SNAPSHOT_HASH_MISMATCH');
      if (!checkpoint.conversationHash) reasons.push('CONVERSATION_HASH_MISSING');
      else if (!isSha(checkpoint.conversationHash)) reasons.push('CONVERSATION_HASH_INVALID');
      else if (checkpoint.conversationHash !== actual) reasons.push('CONVERSATION_HASH_MISMATCH');
    } else {
      // 无 Snapshot 但有 Hash：无法证明内容，拒绝恢复
      if (checkpoint.snapshotHash) reasons.push('SNAPSHOT_MISSING');
      if (checkpoint.conversationHash) reasons.push('CONVERSATION_SNAPSHOT_MISSING');
    }
    if (conversationHash && checkpoint.conversationHash && checkpoint.conversationHash !== conversationHash) {
      reasons.push('CONVERSATION_HASH_MISMATCH');
    }
    if (checkpoint.pendingAction) {
      let actualActionHash = null;
      try { actualActionHash = sha256(canonicalJson(checkpoint.pendingAction)); }
      catch { reasons.push('PENDING_ACTION_INVALID'); }
      if (!checkpoint.pendingActionHash) reasons.push('PENDING_ACTION_HASH_MISSING');
      else if (actualActionHash && checkpoint.pendingActionHash !== actualActionHash) reasons.push('PENDING_ACTION_HASH_MISMATCH');
      const actionHash = checkpoint.pendingAction.actionHash ?? checkpoint.actionHash ?? null;
      try {
        if (!checkpoint.pendingAction.action || typeof checkpoint.pendingAction.action !== 'object') reasons.push('PENDING_ACTION_INVALID');
        else if (actionHash && sha256(canonicalJson(checkpoint.pendingAction.action)) !== actionHash) reasons.push('ACTION_HASH_MISMATCH');
      } catch { reasons.push('PENDING_ACTION_INVALID'); }
      if (!checkpoint.actionSnapshotId) {
        reasons.push('ACTION_SNAPSHOT_MISSING');
      } else if (typeof store.getActionSnapshotById === 'function') {
        const snap = store.getActionSnapshotById(checkpoint.actionSnapshotId);
        if (!snap) reasons.push('ACTION_SNAPSHOT_MISSING');
        else {
          if (actionHash && snap.actionHash !== actionHash) reasons.push('ACTION_SNAPSHOT_HASH_MISMATCH');
          if (snap.requestId !== checkpoint.pendingAction.requestId) reasons.push('ACTION_SNAPSHOT_REQUEST_MISMATCH');
          if (snap.sessionId !== checkpoint.sessionId) reasons.push('ACTION_SNAPSHOT_SESSION_MISMATCH');
          if ((snap.runId ?? null) !== (checkpoint.runId ?? null)) reasons.push('ACTION_SNAPSHOT_RUN_MISMATCH');
          if (Number(snap.turn) !== Number(checkpoint.pendingAction.turn ?? checkpoint.pendingActionTurn ?? checkpoint.turn)) reasons.push('ACTION_SNAPSHOT_TURN_MISMATCH');
          if (checkpoint.engineBuildHash && snap.engineBuildHash && snap.engineBuildHash !== checkpoint.engineBuildHash) reasons.push('ACTION_SNAPSHOT_BUILD_MISMATCH');
          if (checkpoint.responseHash && snap.responseHash !== checkpoint.responseHash) reasons.push('ACTION_SNAPSHOT_RESPONSE_MISMATCH');
        }
      }
    }
    // POC-12.9：即使没有 pendingAction，Checkpoint 引用的 Action Snapshot 也必须完整绑定。
    if (!checkpoint.pendingAction && checkpoint.actionSnapshotId && typeof store.getActionSnapshotById === 'function') {
      const snap = store.getActionSnapshotById(checkpoint.actionSnapshotId);
      if (!snap) reasons.push('ACTION_SNAPSHOT_MISSING');
      else {
        if (snap.sessionId !== checkpoint.sessionId) reasons.push('ACTION_SNAPSHOT_SESSION_MISMATCH');
        if ((snap.runId ?? null) !== (checkpoint.runId ?? null)) reasons.push('ACTION_SNAPSHOT_RUN_MISMATCH');
        if (Number(snap.turn) !== Number(checkpoint.pendingActionTurn ?? checkpoint.turn)) reasons.push('ACTION_SNAPSHOT_TURN_MISMATCH');
        if (checkpoint.actionHash && snap.actionHash !== checkpoint.actionHash) reasons.push('ACTION_SNAPSHOT_HASH_MISMATCH');
        if (checkpoint.responseHash && snap.responseHash !== checkpoint.responseHash) reasons.push('ACTION_SNAPSHOT_RESPONSE_MISMATCH');
        if (checkpoint.engineBuildHash && snap.engineBuildHash && snap.engineBuildHash !== checkpoint.engineBuildHash) reasons.push('ACTION_SNAPSHOT_BUILD_MISMATCH');
      }
    }
    if (manifestHash && checkpoint.contextManifestHash && checkpoint.contextManifestHash !== manifestHash) {
      reasons.push('CONTEXT_MANIFEST_MISMATCH');
    }

    // 状态
    if (['cancelled', 'completed', 'failed'].includes(runStatus)) reasons.push(`RUN_${String(runStatus).toUpperCase()}`);
    if (runStatus === 'outcome_unknown') reasons.push('RUN_OUTCOME_UNKNOWN');
    if (checkpoint.state === 'outcome_unknown') reasons.push('CHECKPOINT_OUTCOME_UNKNOWN');
    if (['completed', 'failed', 'cancelled'].includes(checkpoint.state)) reasons.push('CHECKPOINT_TERMINAL');

    // Deadline：必须存在、未过期；外部传入不能延长
    if (!Number.isFinite(checkpoint.deadlineAt)) reasons.push('CHECKPOINT_DEADLINE_MISSING');
    else if (checkpoint.deadlineAt <= now()) reasons.push('DEADLINE_EXPIRED');
    if (deadlineAt !== null && deadlineAt !== undefined) {
      if (!Number.isFinite(deadlineAt)) reasons.push('DEADLINE_INVALID');
      else if (Number.isFinite(checkpoint.deadlineAt) && deadlineAt > checkpoint.deadlineAt) reasons.push('DEADLINE_EXTEND_FORBIDDEN');
      else if (Number.isFinite(checkpoint.deadlineAt) && deadlineAt < checkpoint.deadlineAt) reasons.push('DEADLINE_MISMATCH');
    }

    // 未结算 Model / 待定 Tool
    if ((checkpoint.unsettledRequestIds ?? []).length > 0) reasons.push('UNSETTLED_MODEL_REQUESTS');
    // 待定 Tool 只有在没有实时 Journal 事实可对账时才直接 Quarantine；
    // 有 Journal 事实时由下方 journal 检查决定（started/outcome_unknown → Quarantine，
    // succeeded → 对账恢复，not_found → 尚未派发可继续）。
    const hasJournalFacts = Boolean(runtimeFacts && Array.isArray(runtimeFacts.journal));
    if ((checkpoint.pendingToolInvocationIds ?? []).length > 0 && !hasJournalFacts) reasons.push('PENDING_TOOL_INVOCATIONS');

    // Model Turn 状态与完整性（如果 Store 提供）
    if (typeof store.listModelTurns === 'function') {
      const turns = store.listModelTurns(checkpoint.sessionId);
      const byRequest = new Map(turns.map((t) => [t.requestId, t]));
      for (const turn of turns) {
        if (['dispatch_started', 'response_received', 'outcome_unknown'].includes(turn.state)) {
          reasons.push(`MODEL_TURN_${String(turn.state).toUpperCase()}`);
          break;
        }
        if (turn.runId && checkpoint.runId && turn.runId !== checkpoint.runId) reasons.push('MODEL_TURN_RUN_MISMATCH');
        if (turn.engineBuildHash && checkpoint.engineBuildHash && turn.engineBuildHash !== checkpoint.engineBuildHash) reasons.push('MODEL_TURN_BUILD_MISMATCH');
      }
      const expectedRequestIds = new Set([
        ...(checkpoint.settledModelRequestIds ?? []),
        ...(checkpoint.unsettledRequestIds ?? []),
        ...(checkpoint.pendingAction?.requestId ? [checkpoint.pendingAction.requestId] : []),
      ]);
      for (const requestId of expectedRequestIds) {
        if (!byRequest.has(requestId)) reasons.push('MODEL_TURN_MISSING');
      }
      if (checkpoint.pendingAction) {
        const turn = byRequest.get(checkpoint.pendingAction.requestId);
        if (turn) {
          if (!['action_persisted', 'action_applied'].includes(turn.state)) reasons.push('MODEL_TURN_STATE_MISMATCH');
          if (checkpoint.actionSnapshotId && turn.actionSnapshotId && turn.actionSnapshotId !== checkpoint.actionSnapshotId) reasons.push('MODEL_TURN_ACTION_MISMATCH');
          if (turn.actionHash && checkpoint.pendingAction.actionHash && turn.actionHash !== checkpoint.pendingAction.actionHash) reasons.push('MODEL_TURN_ACTION_MISMATCH');
          if (turn.responseHash && checkpoint.responseHash && turn.responseHash !== checkpoint.responseHash) reasons.push('MODEL_TURN_RESPONSE_MISMATCH');
        }
      }
      const latest = turns.at(-1);
      if (latest && latest.state === 'action_persisted' && !checkpoint.pendingAction && checkpoint.phase === 'action_persisted') {
        reasons.push('PENDING_ACTION_MISSING');
      }
    }

    // Runtime / Ledger / Journal / Context 实时事实
    if (runtimeFacts) {
      if (runtimeFacts.runStatus && ['cancelled', 'completed', 'failed'].includes(runtimeFacts.runStatus)) {
        const code = `RUN_${String(runtimeFacts.runStatus).toUpperCase()}`;
        if (!reasons.includes(code)) reasons.push(code);
      }
      if (runtimeFacts.runStatus === 'outcome_unknown' && !reasons.includes('RUN_OUTCOME_UNKNOWN')) reasons.push('RUN_OUTCOME_UNKNOWN');
      const ledger = runtimeFacts.ledger ?? null;
      if (ledger) {
        const settled = new Set(ledger.settled ?? []);
        const dispatchStarted = ledger.dispatchStarted ?? [];
        if (dispatchStarted.some((id) => !settled.has(id))) reasons.push('LEDGER_DISPATCH_UNSETTLED');
        if ((ledger.unknownRequests ?? 0) > 0) reasons.push('LEDGER_UNKNOWN_REQUEST');
      }
      const journal = Array.isArray(runtimeFacts.journal) ? runtimeFacts.journal : [];
      if (journal.some((inv) => ['started', 'outcome_unknown'].includes(inv.status ?? inv.outcome))) reasons.push('TOOL_JOURNAL_UNSETTLED');
      if (runtimeFacts.contextOk === false) reasons.push('CONTEXT_AUTHORITY_CHANGED');
    }
    return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
  }

  function restoreSession({
    sessionId, runStatus = null, engineBuild = engineBuildHash, conversationHash = null,
    manifestHash = null, deadlineAt = null, runtimeFacts = null, expected = {},
  } = {}) {
    const checkpoint = loadCheckpoint(sessionId);
    if (!checkpoint) return { mode: 'fresh', canResume: false, reasons: ['NO_CHECKPOINT'], checkpoint: null };
    const validation = validateCheckpoint(checkpoint, {
      runStatus, engineBuild, conversationHash, manifestHash, deadlineAt, runtimeFacts,
      expected: { ...expected, sessionId },
    });
    if (!validation.ok) return { mode: 'quarantine', canResume: false, reasons: validation.reasons, checkpoint };
    if (!checkpoint.conversationSnapshot) return { mode: 'quarantine', canResume: false, reasons: ['NO_CONVERSATION_SNAPSHOT'], checkpoint };
    // 有效 Deadline = min(checkpointDeadline, originalRunDeadline, currentAuthorizedDeadline)
    const rawOriginal = runtimeFacts?.originalDeadlineAt;
    if (runtimeFacts?.originalDeadlineUnavailable === true
      || rawOriginal === null || rawOriginal === undefined || rawOriginal === ''
      || !Number.isFinite(Number(rawOriginal)) || Number(rawOriginal) <= 0) {
      return { mode: 'quarantine', canResume: false, reasons: ['ORIGINAL_RUN_DEADLINE_UNAVAILABLE'], checkpoint };
    }
    const deadlineCandidates = [checkpoint.deadlineAt, runtimeFacts.originalDeadlineAt];
    if (runtimeFacts && Number.isFinite(runtimeFacts.authorizedDeadlineAt)) deadlineCandidates.push(runtimeFacts.authorizedDeadlineAt);
    const effectiveDeadlineAt = Math.min(...deadlineCandidates);
    return {
      mode: 'resume', canResume: true, reasons: [], checkpoint,
      resumeFrom: {
        schemaVersion: checkpoint.schemaVersion,
        sessionId: checkpoint.sessionId,
        runId: checkpoint.runId,
        turn: checkpoint.turn,
        state: checkpoint.state,
        conversation: checkpoint.conversationSnapshot,
        completedToolCallIds: checkpoint.completedToolCallIds,
        toolInvocationRefs: checkpoint.toolInvocationRefs,
        toolCallInvocations: checkpoint.toolCallInvocations,
        toolResults: checkpoint.toolResults,
        settledModelRequestIds: checkpoint.settledModelRequestIds,
        pendingAction: checkpoint.pendingAction,
        actionSnapshotId: checkpoint.actionSnapshotId,
        actionHash: checkpoint.actionHash,
        responseHash: checkpoint.responseHash,
        budget: checkpoint.budgetSnapshot,
        deadlineAt: effectiveDeadlineAt,
        checkpointDeadlineAt: checkpoint.deadlineAt,
        unsettledRequestIds: checkpoint.unsettledRequestIds,
        pendingToolInvocationIds: checkpoint.pendingToolInvocationIds,
        engineBuildHash: checkpoint.engineBuildHash,
        contextManifestHash: checkpoint.contextManifestHash,
        contextSnapshotHash: checkpoint.contextSnapshotHash,
      },
    };
  }

  return {
    save(input) { return store.saveCheckpoint({ ...input, engineBuildHash: input.engineBuildHash ?? engineBuildHash }); },
    latest(sessionId) { return store.latestCheckpoint(sessionId); },
    loadCheckpoint,
    validateCheckpoint,
    restoreSession,
    /**
     * 兼容旧调用：只做计划判定，不实际执行。
     */
    evaluate({ sessionId, runStatus, conversationHash = null, runtimeFacts = null } = {}) {
      const result = restoreSession({ sessionId, runStatus, conversationHash, runtimeFacts });
      return { canResume: result.canResume, mode: result.mode, reasons: result.reasons, checkpoint: result.checkpoint };
    },
    completedToolCallIds(sessionId) {
      const checkpoint = store.latestCheckpoint(sessionId);
      return new Set(checkpoint?.completedToolCallIds ?? []);
    },
  };
}
