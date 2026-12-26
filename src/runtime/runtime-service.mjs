// Runtime Service（POC-04）。
//
// 职责：把「组织授权 → Runtime 门禁 → Run 事实 → Adapter 执行」串成一条受控路径。
//
// 关键不变量：
// 1. 启动 Run 必须先过 Organization Gate 与 Runtime Gate（AND）。
// 2. RunRequested 与 Outbox 记录同事务写入。
// 3. Adapter 确认接受前不能记 accepted。
// 4. 工具调用不经过这里 —— 必须回 Parent 的 Tool Gateway（每次重新授权）。
// 5. 任何失败都不得伪造 completed；不确定就是 outcome_unknown。

import crypto from 'node:crypto';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { evaluateOrganizationPolicy } from '../authorization/policy-evaluator.mjs';
import { evaluateRuntimePolicy, RUNTIME_POLICY_REASONS } from './runtime-policy-gate.mjs';
import { assertTransition, targetStatusOfEvent, isTerminal } from './run-state-machine.mjs';
import { RuntimeError, RUNTIME_ERROR } from './contracts.mjs';
import { createRunProofStore, createInvocationContext } from './run-proof.mjs';
import { openArtifactStore } from './artifact-store.mjs';
import {
  normalizeAdapterEvent, shouldPersistToRunStore, runEventTypeOf,
} from './event-normalizer.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Run 请求指纹：只覆盖规范化后的业务字段（不含时间、不含任意 metadata）。
 * POC-12.5：metadata.agentContext 不进入指纹，避免超大/伪造上下文影响幂等事实。
 */
function runRequestFingerprint({ principalId, membershipId, committeeId, adapterId, text, workId, riskLevel, maxWallClockMs }) {
  return sha256(canonicalJson({
    principalId,
    membershipId: membershipId ?? null,
    committeeId: committeeId ?? null,
    adapterId,
    text: String(text ?? ''),
    workId: workId ?? null,
    riskLevel: riskLevel ?? 'low',
    maxWallClockMs: maxWallClockMs ?? null,
  }));
}

/**
 * 外部 Run Request 的 metadata 严格白名单：只保留业务标签。
 * agentContext / 权限字段一律丢弃，不进入 Outbox、日志或指纹。
 */
function normalizeRequestMetadata(metadata) {
  if (metadata === null || metadata === undefined) return null;
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new RuntimeError('metadata 必须是对象或 null', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  }
  const out = {};
  if (metadata.labels && typeof metadata.labels === 'object' && !Array.isArray(metadata.labels)) {
    const labels = {};
    for (const [key, value] of Object.entries(metadata.labels).slice(0, 20)) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) continue;
      if (typeof value !== 'string' || value.length > 128) continue;
      labels[key] = value;
    }
    if (Object.keys(labels).length > 0) out.labels = labels;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 创建 Runtime Service。
 *
 * @param {object} deps
 * @param {object} deps.runStore
 * @param {object} deps.registry Adapter Registry
 * @param {object} deps.orgStore Org Store（只读快照用）
 * @param {function} deps.assertContext 实例绑定的上下文校验
 * @param {string} deps.mode Committee 模式
 * @param {function} [deps.now]
 * @param {string} deps.artifactDir
 */
export function createRuntimeService({ onAgentEvent = null, agentContextResolver = null, actorContextOf = null, contextBudget = null,
  runStore,
  registry,
  orgStore,
  assertContext,
  mode,
  now = () => Date.now(),
  artifactDir,
  maxConcurrentRuns = 1,
  workPackageService = null,
  // Run 创建（RunRequested 落库）后立刻回调，供调用方绑定该 Run 的 ActorContext。
  // 必须早于派发：Worker 可能在 startRun 返回前就发出工具请求。
  onRunCreated = null,
}) {
  let workPackageServiceRef = workPackageService;
  const proofs = createRunProofStore({ now });
  const artifacts = openArtifactStore({ dir: artifactDir, runStore });

  /** runRequestId → runId，用于幂等（启动时从持久化 Run 恢复） */
  const requestIndex = new Map();
  const activeStatuses = new Set(['requested', 'queued', 'dispatching', 'accepted', 'running', 'waiting', 'cancelling', 'resuming']);
  let admittedCount = 0;
  for (const r of runStore.listRuns()) {
    if (r.requestId) requestIndex.set(r.requestId, r.runId);
    if (activeStatuses.has(r.status)) admittedCount += 1;
  }

  let contextBudgetRef = contextBudget;
  function setContextBudget(budget) { contextBudgetRef = budget; }

  function nowIso() { return new Date(now()).toISOString(); }

  function appendRunEvent(input) {
    return runStore.appendEvent(input);
  }

  /**
   * 启动一次 Run。
   *
   * @param {object} params
   * @param {object} params.actorContext
   * @param {string} params.runRequestId
   * @param {string} params.adapterId
   * @param {string} [params.committeeId]
   * @param {string} params.text
   * @param {object} [params.metadata]
   * @param {string} [params.riskLevel='low']
   */
  async function requestRun({
    actorContext, runRequestId, adapterId, committeeId = null, text, metadata = null, riskLevel = 'low', workId = null,
    maxWallClockMs = null,
  } = {}) {
    // ---- 1) 身份（实例绑定校验）----
    const context = assertContext(actorContext);
    const principalId = context.principalId;

    if (typeof runRequestId !== 'string' || runRequestId === '') {
      throw new RuntimeError('runRequestId 必须是非空字符串', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
    }
    if (typeof text !== 'string') {
      throw new RuntimeError('text 必须是字符串', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
    }
    // POC-12.7：规范化并持久化原始 Run 预算与绝对 Deadline。
    // 当前全局配置只能作为新 Run 的预算上限输入，绝不作为恢复时历史 Run 的事实来源。
    const RUN_MAX_WALL_CLOCK_MS = 3600000;
    const defaultBudgetMs = Number(contextBudgetRef?.maxWallClockMs ?? 120000);
    if (maxWallClockMs !== null && maxWallClockMs !== undefined
      && (!Number.isInteger(maxWallClockMs) || maxWallClockMs <= 0 || maxWallClockMs > RUN_MAX_WALL_CLOCK_MS)) {
      throw new RuntimeError(`maxWallClockMs 必须是 1..${RUN_MAX_WALL_CLOCK_MS} 的整数`, { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
    }
    const originalMaxWallClockMs = Number.isInteger(maxWallClockMs) && maxWallClockMs > 0
      ? maxWallClockMs : defaultBudgetMs;
    if (!Number.isInteger(originalMaxWallClockMs) || originalMaxWallClockMs <= 0 || originalMaxWallClockMs > RUN_MAX_WALL_CLOCK_MS) {
      throw new RuntimeError('Run 原始预算非法', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
    }
    const createdAtMs = now();
    const originalDeadlineAt = createdAtMs + originalMaxWallClockMs;
    const requestPayloadBase = { createdAtMs, originalDeadlineAt };
    // ---- 2) 幂等（持久化 Store 是唯一事实来源；内存 Map 只是缓存） ----
    const safeMetadata = normalizeRequestMetadata(metadata);
    const fingerprint = runRequestFingerprint({
      principalId, membershipId: null, committeeId, adapterId, text, workId, riskLevel, maxWallClockMs: originalMaxWallClockMs,
    });
    const persistedPrior = runStore.getRunByRequestId(runRequestId);
    if (persistedPrior && !requestIndex.has(runRequestId)) requestIndex.set(runRequestId, persistedPrior.runId);
    const priorRunId = requestIndex.get(runRequestId);
    if (priorRunId) {
      const prior = runStore.getRun(priorRunId);
      if (prior) {
        if (prior.requestFingerprint !== fingerprint) {
          throw new RuntimeError(
            `runRequestId 冲突：${runRequestId} 已用于不同请求`,
            { code: 'RUNTIME_RUN_IDEMPOTENCY_CONFLICT', details: { runRequestId, runId: prior.runId } },
          );
        }
        // 同请求重复提交：返回既有 Run，不重复启动
        return { runId: prior.runId, status: prior.status, replay: true, run: prior };
      }
    }

    // ---- 3) 组织快照 + 组织门禁 ----
    const snapshot = orgStore.readSnapshot();
    const adapterRecord = registry.get(adapterId);
    if (!adapterRecord) {
      throw new RuntimeError(`未注册的 Adapter：${adapterId}`, {
        code: RUNTIME_ERROR.ADAPTER_NOT_FOUND, details: { adapterId },
      });
    }

    const orgDecision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action: 'runtime.run.start',
      resource: { type: 'runtime_adapter', id: adapterId, dataDomains: ['runtime'] },
      riskLevel,
    }, { now: now() });

    if (orgDecision.outcome !== 'allow') {
      throw new RuntimeError(
        `组织门禁拒绝启动 Run：${orgDecision.reasonCodes.join(',')}`,
        { code: RUNTIME_ERROR.POLICY_DENIED, details: { stage: 'organization', decision: orgDecision } },
      );
    }

    // ---- 4) Runtime 门禁（AND）----
    let resolved;
    try {
      resolved = await registry.resolveForRun(adapterId);
    } catch (error) {
      throw new RuntimeError(
        `Runtime 门禁拒绝：${error?.message ?? error}`,
        { code: RUNTIME_ERROR.POLICY_DENIED, details: { stage: 'runtime', reason: error?.code }, cause: error },
      );
    }

    const runtimeDecision = evaluateRuntimePolicy({
      mode,
      adapterRecord: resolved.record,
      attested: resolved.attested,
      action: 'runtime.run.start',
      riskLevel,
      now: nowIso(),
    });

    if (runtimeDecision.outcome !== 'allow') {
      throw new RuntimeError(
        `Runtime 门禁拒绝启动 Run：${runtimeDecision.reasonCodes.join(',')}`,
        { code: RUNTIME_ERROR.POLICY_DENIED, details: { stage: 'runtime', decision: runtimeDecision } },
      );
    }

    // ---- 5) 落 RunRequested + Outbox（同事务）----
    const runId = `run-${crypto.randomBytes(10).toString('hex')}`;
    const commandId = `disp-${crypto.randomBytes(8).toString('hex')}`;
    const memberId = snapshot.memberships.find(
      (m) => m.principal_id === principalId && m.status === 'active'
        && (committeeId === null || m.committee_id === committeeId),
    );

    const requestPayload = {
      principalId,
      membershipId: memberId?.membership_id ?? null,
      committeeId: memberId?.committee_id ?? committeeId,
      mandateIds: orgDecision.mandateIds ?? [],
      organizationRevision: snapshot.revision,
      policyVersion: orgDecision.policyVersion,
      adapterId: resolved.record.adapterId,
      adapterVersion: resolved.record.adapterVersion,
      requestId: runRequestId,
      requestFingerprint: fingerprint,
      text,
      workId,
      originalMaxWallClockMs,
      originalDeadlineAt,
    };

    // ---- RunRequested 与 Outbox 必须在**同一事务**提交 ----
    // POC-08 缺陷：先 appendEvents（自带事务已提交），再 putOutbox（另一事务）。
    // 中间崩溃会留下「有 Run 无 Outbox」的僵尸 Run——永不派发、永不到终态、
    // Recovery 也无从判断它该不该跑。POC-09 改为原子提交：
    // 事件写失败或 Outbox 写失败都整体回滚，不会留下半截状态。
    let commit;
    try {
      commit = runStore.appendEventsWithOutbox(
        [{
          runId,
          eventType: 'RunRequested',
          adapterId: resolved.record.adapterId,
          payload: { ...requestPayload, createdAtMs, originalDeadlineAt },
          recordedAt: new Date(createdAtMs).toISOString(),
          idempotencyKey: `requested:${runRequestId}`,
        }],
        {
          commandId,
          runId,
          adapterId: resolved.record.adapterId,
          payload: { runId, text, requestFingerprint: fingerprint, workId, riskLevel, maxWallClockMs, metadata: safeMetadata },
          state: 'pending',
          requestFingerprint: fingerprint,
        },
        { expectedStreamSequence: runStore.currentStreamSequence(), admission: { maxConcurrentRuns } },
      );
      if (commit?.replayRunId) {
        const prior = runStore.getRun(commit.replayRunId);
        if (prior && prior.requestFingerprint !== fingerprint) {
          throw new RuntimeError(
            `runRequestId 冲突：${runRequestId} 已用于不同请求`,
            { code: 'RUNTIME_RUN_IDEMPOTENCY_CONFLICT', details: { runRequestId, runId: prior.runId } },
          );
        }
        return { runId: prior.runId, status: prior.status, replay: true, run: prior };
      }
    } catch (error) {
      if (error?.code === 'RUNTIME_RUN_IDEMPOTENCY_CONFLICT') throw error;
      if (error?.code === 'RUN_REQUEST_ID_CONFLICT') {
        throw new RuntimeError(
          `runRequestId 冲突：${runRequestId} 已用于不同请求`,
          { code: 'RUNTIME_RUN_IDEMPOTENCY_CONFLICT', details: { runRequestId }, cause: error },
        );
      }
      if (error?.code === 'RUN_CONCURRENCY_LIMIT') {
        throw new RuntimeError(`并发 Run 已达上限 ${maxConcurrentRuns}`, {
          code: 'RUNTIME_CONCURRENCY_LIMIT', details: { maxConcurrentRuns }, cause: error,
        });
      }
      // 整体回滚：Run 事件与 Outbox 都不存在，不存在僵尸状态。
      // 不写 RunFailed（因为 Run 本身没有落库，写事件会再创建它）。
      throw new RuntimeError('Run 与 Outbox 原子提交失败，未创建 Run', {
        code: RUNTIME_ERROR.START_FAILED, details: { runId, commandId }, cause: error,
      });
    }

    requestIndex.set(runRequestId, runId);
    runStore.upsertObservation(runId, {
      adapterId: resolved.record.adapterId, phase: 'requested', dispatchState: 'pending', lastObservedAt: nowIso(),
    });
    // 关键：在派发之前绑定上下文，否则 Worker 的工具请求会因找不到上下文被拒
    if (typeof onRunCreated === 'function') {
      try {
        onRunCreated({ runId, actorContext: context });
      } catch (error) {
        runStore.updateOutboxState(commandId, 'blocked', { error: 'RUN_CONTEXT_BIND_FAILED', bumpAttempts: true });
        appendRunEvent({
          runId, eventType: 'RunFailed', adapterId: resolved.record.adapterId,
          payload: { errorCode: 'RUN_CONTEXT_BIND_FAILED', detail: String(error?.message ?? error).slice(0, 200) },
        });
        throw new RuntimeError('Run ActorContext 绑定失败，拒绝派发', {
          code: 'RUNTIME_CONTEXT_BIND_FAILED', details: { runId }, cause: error,
        });
      }
    }

    // ---- 5.5) WorkPackage 预先绑定：必须在真实派发（produce side effects）之前 ----
    let workBinding = null;
    if (workId) {
      try {
        if (!workPackageServiceRef) throw new RuntimeError('未配置 WorkPackage 服务', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
        workBinding = workPackageServiceRef.linkRun({ workId, runId, actorRef: `principal:${principalId}` });
      } catch (error) {
        runStore.updateOutboxState(commandId, 'blocked', { error: `WORK_LINK_FAILED: ${String(error?.message ?? error).slice(0, 160)}` });
        appendRunEvent({
          runId, eventType: 'RunFailed', adapterId: resolved.record.adapterId,
          payload: { errorCode: 'WORK_LINK_FAILED', detail: String(error?.message ?? error).slice(0, 200) },
        });
        throw new RuntimeError('WorkPackage 与 Run 绑定失败，拒绝派发（无副作用）', {
          code: 'RUNTIME_WORK_LINK_FAILED', details: { runId, workId }, cause: error,
        });
      }
    }
    return { runId, status: 'requested', replay: false, commandId, workBinding };
  }

  /**
   * 派发已持久化的 RunRequested。
   *
   * POC-12.5 严格 Outbox 不变量（fail-closed）：
   *   - 恰好一条 Outbox；Run/Adapter/Fingerprint 绑定一致；
   *   - 状态机：pending/retryable → claimed → dispatching → delivered | outcome_unknown；
   *   - 任何缺失/重复/不一致/已 Claim/已 DispatchStarted 都不得启动 Adapter。
   */
  async function dispatchRun({ runId } = {}) {
    const run = runStore.getRun(runId);
    if (!run) throw new RuntimeError(`Run 不存在：${runId}`, { code: 'RUNTIME_ERROR.RUN_NOT_FOUND' });
    if (isTerminal(run.status)) return { runId, status: run.status, replay: true, run };

    const outboxRows = typeof runStore.listOutboxForRun === 'function'
      ? runStore.listOutboxForRun(runId)
      : runStore.listOutbox().filter((o) => o.runId === runId);
    if (outboxRows.length === 0) {
      appendRunEvent({ runId, eventType: 'RunFailed', adapterId: run.adapterId,
        payload: { errorCode: 'RUNTIME_OUTBOX_MISSING' }, idempotencyKey: `dispatch:outbox-missing:${runId}` });
      throw new RuntimeError('Run 没有 Dispatch Outbox，拒绝启动 Adapter', {
        code: 'RUNTIME_OUTBOX_MISSING', details: { runId },
      });
    }
    if (outboxRows.length > 1) {
      appendRunEvent({ runId, eventType: 'RunFailed', adapterId: run.adapterId,
        payload: { errorCode: 'RUNTIME_OUTBOX_DUPLICATE' }, idempotencyKey: `dispatch:outbox-duplicate:${runId}` });
      throw new RuntimeError('Run 存在多条 Dispatch Outbox，拒绝启动 Adapter', {
        code: 'RUNTIME_OUTBOX_DUPLICATE', details: { runId, count: outboxRows.length },
      });
    }
    const outbox = outboxRows[0];
    const commandId = outbox.commandId;
    if (outbox.runId !== runId) {
      throw new RuntimeError('Outbox 与 Run ID 不一致，拒绝派发', { code: 'RUNTIME_OUTBOX_MISMATCH', details: { runId } });
    }
    if (outbox.adapterId !== run.adapterId) {
      appendRunEvent({ runId, eventType: 'RunFailed', adapterId: run.adapterId,
        payload: { errorCode: 'RUNTIME_OUTBOX_MISMATCH' }, idempotencyKey: `dispatch:adapter-mismatch:${runId}` });
      throw new RuntimeError('Outbox Adapter 与 Run Adapter 不一致，拒绝派发', {
        code: 'RUNTIME_OUTBOX_MISMATCH', details: { runId, runAdapter: run.adapterId, outboxAdapter: outbox.adapterId },
      });
    }
    if (outbox.requestFingerprint && run.requestFingerprint && outbox.requestFingerprint !== run.requestFingerprint) {
      appendRunEvent({ runId, eventType: 'RunFailed', adapterId: run.adapterId,
        payload: { errorCode: 'RUNTIME_OUTBOX_MISMATCH' }, idempotencyKey: `dispatch:fingerprint-mismatch:${runId}` });
      throw new RuntimeError('Outbox Fingerprint 与 Run Fingerprint 不一致，拒绝派发', {
        code: 'RUNTIME_OUTBOX_MISMATCH', details: { runId },
      });
    }
    // 已有 DispatchStarted：绝不重新启动 Adapter（Lease 过期也不例外）
    const priorEvents = typeof runStore.listRunEvents === 'function' ? runStore.listRunEvents(runId) : [];
    if (priorEvents.some((e) => e.eventType === 'RunDispatchStarted')) {
      appendRunEvent({ runId, eventType: 'RunOutcomeUnknown', adapterId: run.adapterId,
        payload: { errorCode: 'DISPATCH_ALREADY_STARTED' }, idempotencyKey: `dispatch:already-started:${runId}` });
      runStore.upsertObservation(runId, { phase: 'outcome_unknown', dispatchState: 'outcome_unknown', outcomeUnknown: true, lastObservedAt: nowIso() });
      throw new RuntimeError('DispatchStarted 已存在，拒绝重复派发（结果未知）', {
        code: 'RUNTIME_OUTCOME_UNKNOWN', details: { runId },
      });
    }
    if (outbox.state === 'claimed' || outbox.state === 'dispatching') {
      // 已有 Dispatcher 持有（或正在派发）：不得启动第二个 Adapter
      throw new RuntimeError(`Outbox 已被持有（${outbox.state}），拒绝重复派发`, {
        code: 'RUNTIME_OUTBOX_CLAIM_CONFLICT', details: { runId, commandId, state: outbox.state },
      });
    }
    if (!['pending', 'retryable'].includes(outbox.state)) {
      // delivered/acknowledged/outcome_unknown/blocked/dead_letter：不启动 Adapter，按既有状态 Replay
      const current = runStore.getRun(runId);
      return { runId, status: current?.status ?? null, replay: true, run: current, outboxState: outbox.state };
    }
    const resolved = await registry.resolveForRun(run.adapterId);
    const claimed = runStore.claimOutbox({ commandId, leaseMs: 60000, claimedBy: 'runtime-supervisor' });
    if (!claimed) {
      throw new RuntimeError('Outbox Claim 已被其他 Dispatcher 持有，拒绝派发', {
        code: 'RUNTIME_OUTBOX_CLAIM_CONFLICT', details: { runId, commandId },
      });
    }
    const workId = outbox?.payload?.workId ?? outbox?.payload?.metadata?.workId ?? null;
    const actorContext = typeof actorContextOf === 'function' ? actorContextOf(runId) : null;
    let launchContext = null;
    if (agentContextResolver && (typeof agentContextResolver === 'function' || typeof agentContextResolver.resolve === 'function')) {
      try {
        launchContext = typeof agentContextResolver === 'function'
          ? await agentContextResolver({ runId, run: runStore.getRun(runId), actorContext, workId })
          : await agentContextResolver.resolve({ runId, run: runStore.getRun(runId), actorContext, workId });
      } catch (error) {
        if (commandId) runStore.updateOutboxState(commandId, 'blocked', { error: String(error?.code ?? error?.message ?? error).slice(0, 200), bumpAttempts: true });
        appendRunEvent({ runId, eventType: 'RunFailed', adapterId: run.adapterId,
          payload: { errorCode: error?.code ?? 'RUNTIME_CONTEXT_INVALID', detail: String(error?.message ?? error).slice(0, 200) } });
        throw new RuntimeError('Parent Agent Context 构建失败，拒绝派发', {
          code: 'RUNTIME_CONTEXT_RESOLVE_FAILED', details: { runId, reason: error?.code ?? null }, cause: error,
        });
      }
    }
    const invocationContext = createInvocationContext({
      runId, principalId: run.principalId, membershipId: run.membershipId,
      committeeId: run.committeeId, mandateIds: run.mandateIds,
      organizationRevision: run.organizationRevision, policyVersion: run.policyVersion,
      adapterId: run.adapterId, requestFingerprint: run.requestFingerprint, now,
    });
    try {
      await resolved.record.adapter.prepare(invocationContext);
    } catch (error) {
      if (commandId) runStore.updateOutboxState(commandId, 'blocked', { error: String(error?.message ?? error).slice(0, 200), bumpAttempts: true });
      appendRunEvent({ runId, eventType: 'RunFailed', adapterId: run.adapterId,
        payload: { errorCode: 'RUNTIME_PREPARE_FAILED', detail: String(error?.message ?? error).slice(0, 200) } });
      throw new RuntimeError('Adapter prepare 失败', { code: RUNTIME_ERROR.PREPARE_FAILED, details: { runId }, cause: error });
    }
    const dispatching = runStore.transitionOutbox({
      commandId, from: ['claimed'], to: 'dispatching', bumpAttempts: false,
    });
    if (!dispatching) {
      throw new RuntimeError('Outbox 状态转移失败（claimed → dispatching），拒绝启动 Adapter', {
        code: 'RUNTIME_OUTBOX_MISMATCH', details: { runId, commandId },
      });
    }
    appendRunEvent({ runId, eventType: 'RunDispatchStarted', adapterId: run.adapterId, payload: {} });
    const { proof } = proofs.issue(runId);
    let startResult;
    try {
      startResult = await resolved.record.adapter.startRun({
        runId, text: run.requestText ?? '', invocationContext, proof,
        metadata: { workId, agentContext: launchContext },
      });
    } catch (error) {
      runStore.transitionOutbox({
        commandId, from: ['dispatching'], to: 'outcome_unknown',
        error: String(error?.message ?? error).slice(0, 200), bumpAttempts: true,
      });
      appendRunEvent({ runId, eventType: 'RunOutcomeUnknown', adapterId: run.adapterId,
        payload: { errorCode: 'RUNTIME_START_UNCERTAIN' } });
      throw new RuntimeError('Adapter 启动结果未知，Run 已标记 outcome_unknown', {
        code: RUNTIME_ERROR.OUTCOME_UNKNOWN, details: { runId }, cause: error,
      });
    }
    const delivered = runStore.transitionOutbox({ commandId, from: ['dispatching'], to: 'delivered', bumpAttempts: true });
    if (!delivered) {
      appendRunEvent({ runId, eventType: 'RunOutcomeUnknown', adapterId: run.adapterId,
        payload: { errorCode: 'RUNTIME_OUTBOX_DELIVERY_CONFLICT' }, idempotencyKey: `dispatch:delivery-conflict:${runId}` });
      throw new RuntimeError('Outbox 交付状态转移失败，Run 标记 outcome_unknown', {
        code: RUNTIME_ERROR.OUTCOME_UNKNOWN, details: { runId },
      });
    }
    appendRunEvent({ runId, eventType: 'RunAccepted', adapterId: run.adapterId,
      externalRunId: startResult.externalRunId ?? null,
      payload: { externalRunId: startResult.externalRunId ?? null, runtimeIdentity: resolved.attested } });
    runStore.upsertObservation(runId, {
      adapterId: run.adapterId, externalRunId: startResult.externalRunId ?? null,
      phase: 'accepted', dispatchState: 'accepted', lastObservedAt: nowIso(),
      worker: { workerPid: startResult.workerPid ?? null, progress: 0 },
    });
    // 关键：立即返回 Accepted；后台 Event Pump 持续观察，不阻塞调用方。
    startRunPump(runId);
    return { runId, status: 'accepted', replay: false, run: runStore.getRun(runId) };
  }

  const pumpPromises = new Map();
  let serviceClosed = false;
  function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  /** 有界 Event Pump：从持久化 cursor 继续，幂等落库，终态后停止。 */
  function startRunPump(runId) {
    if (pumpPromises.has(runId)) return pumpPromises.get(runId);
    const promise = (async () => {
      try {
        const startedAt = now();
        while (!serviceClosed) {
          let run;
          try { run = runStore.getRun(runId); } catch { return null; }
          if (!run || isTerminal(run.status)) return run;
          if (now() - startedAt > 30 * 60 * 1000) {
            appendRunEvent({ runId, eventType: 'RunOutcomeUnknown', adapterId: run.adapterId, payload: { errorCode: 'SUPERVISOR_OBSERVE_TIMEOUT' } });
            runStore.upsertObservation(runId, { phase: 'outcome_unknown', outcomeUnknown: true, lastObservedAt: nowIso() });
            return runStore.getRun(runId);
          }
          try { await observeRun(runId); } catch { /* 观察失败不猜，下一轮继续 */ }
          await sleep(30);
        }
        return null;
      } catch { return null; }
    })().finally(() => { pumpPromises.delete(runId); });
    pumpPromises.set(runId, promise);
    return promise;
  }

  /** 单次观察：消费 Adapter 事件 + 持久化 cursor + 终态判定。 */
  async function observeRun(runId) {
    const run = runStore.getRun(runId);
    if (!run || isTerminal(run.status)) return run;
    const record = registry.get(run.adapterId);
    if (!record) return run;
    const observation = runStore.getObservation(runId) ?? { eventCursor: 0 };
    const advanced = await advanceFromAdapter(runId, record, run.externalRunId ?? null, { cursor: observation.eventCursor ?? 0 });
    const statusInfo = typeof record.adapter.inspectRunStatus === 'function'
      ? await record.adapter.inspectRunStatus(runId).catch(() => null) : null;
    const patch = {
      lastObservedAt: nowIso(),
      eventCursor: advanced.cursor,
      ...(statusInfo?.workerPid ? { worker: { workerPid: statusInfo.workerPid } } : {}),
      ...(statusInfo?.cancellation ? { cancellationState: statusInfo.cancellation } : {}),
    };
    const latest = runStore.getRun(runId);
    if (latest && isTerminal(latest.status)) {
      patch.phase = latest.status; patch.dispatchState = 'terminal';
      patch.terminationState = latest.status === 'outcome_unknown' ? 'termination_unknown' : (latest.status === 'completed' ? 'terminated' : latest.status);
      patch.outcomeUnknown = latest.status === 'outcome_unknown';
    } else if (statusInfo && statusInfo.observable === false) {
      patch.phase = 'outcome_unknown'; patch.dispatchState = 'outcome_unknown'; patch.outcomeUnknown = true;
      patch.terminationState = 'termination_unknown';
      if (latest) appendRunEvent({ runId, eventType: 'RunOutcomeUnknown', adapterId: latest.adapterId,
        payload: { errorCode: 'SUPERVISOR_LOST_WORKER' }, idempotencyKey: `observe:lost:${runId}` });
    } else if (statusInfo?.status) {
      patch.phase = statusInfo.status === 'running' ? 'running' : statusInfo.status;
    }
    runStore.upsertObservation(runId, patch);
    return runStore.getRun(runId);
  }

  async function waitForRun({ runId, timeoutMs = 120000 } = {}) {
    const deadline = now() + Math.max(1, timeoutMs);
    startRunPump(runId);
    while (now() < deadline) {
      const run = runStore.getRun(runId);
      if (run && isTerminal(run.status)) {
        const adapterRecord = registry.get(run.adapterId);
        if (adapterRecord && typeof adapterRecord.adapter.waitForTerminal === 'function') {
          try { await adapterRecord.adapter.waitForTerminal(runId); } catch { /* ignore */ }
        }
        return runStore.getRun(runId);
      }
      await sleep(25);
    }
    const current = runStore.getRun(runId);
    throw new RuntimeError('等待 Run 终态超时（Run 可能仍在执行）', {
      code: RUNTIME_ERROR.WAIT_TIMEOUT ?? 'RUNTIME_WAIT_TIMEOUT', details: { runId, status: current?.status ?? null },
    });
  }

  async function inspectRunDetailed({ runId } = {}) {
    const run = runStore.getRun(runId);
    if (!run) return null;
    return { run, observation: runStore.getObservation(runId) };
  }



  /**
   * 从 Adapter 拉事件并推进 Run 状态。
   * 这是「观察事实」，不是「猜测事实」。
   */
  async function advanceFromAdapter(runId, record, externalRunId, { cursor = 0 } = {}) {
    const run = runStore.getRun(runId);
    if (!run || isTerminal(run.status)) return { cursor, terminal: true };

    let stream;
    try {
      stream = await record.adapter.streamEvents(runId, { cursor });
    } catch {
      return { cursor, terminal: false };
    }
    const events = Array.isArray(stream?.events) ? stream.events : [];
    let nextCursor = Number(stream?.nextCursor ?? cursor);

    for (const raw of events) {
      nextCursor = Math.max(nextCursor, Number(raw.sequence ?? 0));
      if (raw.kind === 'agent_event' && typeof onAgentEvent === 'function') {
        try {
          onAgentEvent({ runId, sessionId: raw.payload?.event?.sessionId ?? null, event: raw.payload?.event ?? null });
        } catch (error) {
          if (process.env.DEBUG_AGENT_EVENT) console.error('DEBUG agent event persist', error);
          appendRunEvent({ runId, eventType: 'RunOutcomeUnknown', adapterId: record.adapterId,
            payload: { errorCode: 'AGENT_SESSION_PERSIST_FAILED', detail: String(error?.message ?? error).slice(0, 200) },
            idempotencyKey: `agent-session-failure:${runId}` });
          runStore.upsertObservation(runId, { phase: 'outcome_unknown', outcomeUnknown: true, lastObservedAt: nowIso() });
        }
        continue;
      }
      if (raw.kind === 'agent_checkpoint' && typeof onAgentEvent === 'function') {
        try {
          onAgentEvent({ runId, sessionId: raw.payload?.checkpoint?.sessionId ?? null, checkpoint: raw.payload?.checkpoint ?? null });
        } catch (error) {
          if (process.env.DEBUG_AGENT_EVENT) console.error('DEBUG checkpoint persist', error);
          appendRunEvent({ runId, eventType: 'RunOutcomeUnknown', adapterId: record.adapterId,
            payload: { errorCode: 'AGENT_CHECKPOINT_PERSIST_FAILED', detail: String(error?.message ?? error).slice(0, 200) },
            idempotencyKey: `agent-checkpoint-failure:${runId}` });
          runStore.upsertObservation(runId, { phase: 'outcome_unknown', outcomeUnknown: true, lastObservedAt: nowIso() });
        }
        continue;
      }
      if (!shouldPersistToRunStore(raw.kind)) continue;
      const normalized = normalizeAdapterEvent(raw, {
        runId,
        adapterId: record.adapterId,
        adapterVersion: record.adapterVersion,
        sequence: raw.sequence,
      });
      const eventType = runEventTypeOf(normalized.kind, normalized.status);

      const current = runStore.getRun(runId);
      if (!current || isTerminal(current.status)) continue;

      const target = targetStatusOfEvent(eventType, normalized.payload ?? {});
      // 只在合法转换时推进；不合法就跳过（Adapter 不能强行改状态）
      if (target !== null) {
        try {
          assertTransition(current.status, target, { runId, reason: `adapter:${normalized.kind}` });
        } catch {
          continue;
        }
      }

      appendRunEvent({
        runId,
        eventType,
        adapterId: record.adapterId,
        externalRunId,
        payload: buildRunPayload(normalized, eventType),
        idempotencyKey: `adapter:${record.adapterId}:${runId}:${raw.sequence}`,
      });

      if (eventType === 'RunCompleted') {
        await attachResultArtifact(runId, record);
      }
    }
    const latest = runStore.getRun(runId);
    return { cursor: nextCursor, terminal: latest ? isTerminal(latest.status) : false };
  }

  /** 把 Adapter 事件 payload 转成 Run Store payload（只保留必要字段）。 */
  function buildRunPayload(normalized, eventType) {
    const p = normalized.payload ?? {};
    switch (eventType) {
      case 'RunCompleted':
        return {
          resultSummary: p.result?.text ? { textPreview: String(p.result.text).slice(0, 500), length: String(p.result.text).length } : null,
          usage: p.result?.usage ?? null,
        };
      case 'RunFailed':
        return { errorCode: p.errorCode ?? 'RUNTIME_ADAPTER_FAILED', detail: p.detail ?? null };
      case 'RunOutcomeUnknown':
        return { errorCode: p.errorCode ?? 'RUNTIME_OUTCOME_UNKNOWN', detail: p.reason ?? p.detail ?? null };
      case 'RunWaiting':
        return { reason: p.reason ?? null };
      default:
        return {};
    }
  }

  /** 完成时把结果存为 Artifact（先存内容，再记 RunCompleted 的引用）。 */
  async function attachResultArtifact(runId, record) {
    try {
      // 先等 Adapter 的 monitor 完成两阶段收集（已完成 Run 不提前验收 Artifact）
      if (typeof record.adapter.waitForTerminal === 'function') {
        try { await record.adapter.waitForTerminal(runId); } catch { /* 以 collect 结果为准 */ }
      }
      const collected = await record.adapter.collectArtifacts(runId);
      const list = Array.isArray(collected?.artifacts) ? collected.artifacts : [];
      for (const item of list) {
        const meta = artifacts.save({
          runId,
          kind: item.kind ?? 'result',
          mediaType: item.mediaType ?? 'text/plain',
          content: item.content ?? '',
          classification: item.classification ?? 'internal',
        });
        appendRunEvent({
          runId,
          eventType: 'RunArtifactAttached',
          adapterId: record.adapterId,
          payload: { artifactId: meta.artifactId, kind: meta.kind, sha256: meta.sha256, size: meta.size },
        });
      }
    } catch {
      // Artifact 失败不影响 Run 状态事实，但也不伪造成功
    }
  }

  // ---- 取消 ----

  async function cancelRun({ actorContext, runId, reason = null } = {}) {
    const context = assertContext(actorContext);
    const run = runStore.getRun(runId);
    if (!run) {
      throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND, details: { runId } });
    }

    // 组织门禁：runtime.run.cancel
    const snapshot = orgStore.readSnapshot();
    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action: 'runtime.run.cancel',
      resource: { type: 'runtime_run', id: runId, dataDomains: ['runtime'] },
    }, { now: now() });
    if (decision.outcome !== 'allow') {
      throw new RuntimeError(`组织门禁拒绝取消：${decision.reasonCodes.join(',')}`, {
        code: RUNTIME_ERROR.POLICY_DENIED, details: { decision },
      });
    }

    if (isTerminal(run.status)) {
      return { runId, status: run.status, cancelled: run.status === 'cancelled', reason: 'already terminal' };
    }

    const record = registry.get(run.adapterId);
    if (!record) {
      throw new RuntimeError(`Run 的 Adapter 已不存在：${run.adapterId}`, {
        code: RUNTIME_ERROR.ADAPTER_NOT_FOUND,
      });
    }

    appendRunEvent({
      runId, eventType: 'RunCancelRequested', adapterId: run.adapterId,
      payload: { reason, requestedBy: context.principalId },
    });

    let result;
    try {
      result = await record.adapter.cancelRun({ runId, reason });
    } catch (error) {
      // 取消无法确认：保持 cancelling，不伪造 cancelled
      throw new RuntimeError('取消请求已发出但无法确认结果', {
        code: RUNTIME_ERROR.CANCEL_UNCONFIRMED, details: { runId }, cause: error,
      });
    }

    if (result?.cancelled === true) {
      appendRunEvent({ runId, eventType: 'RunCancelConfirmed', adapterId: run.adapterId, payload: {} });
      proofs.revoke(runId);
      return { runId, status: 'cancelled', cancelled: true };
    }

    // 未确认：保留 cancelling
    return { runId, status: runStore.getRun(runId)?.status ?? 'cancelling', cancelled: false, reason: result?.reason ?? 'unconfirmed' };
  }

  // ---- 查询 ----

  function inspectRun({ actorContext, runId } = {}) {
    const context = assertContext(actorContext);
    const run = runStore.getRun(runId);
    if (!run) {
      throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
    }
    assertRunAccess(context, run, 'runtime.run.inspect');
    return run;
  }

  function getResult({ actorContext, runId } = {}) {
    const context = assertContext(actorContext);
    const run = runStore.getRun(runId);
    if (!run) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
    assertRunAccess(context, run, 'runtime.run.result.read');
    if (run.status !== 'completed') {
      throw new RuntimeError(`Run 未完成，没有结果：${run.status}`, {
        code: RUNTIME_ERROR.RUN_STATE_CONFLICT, details: { runId, status: run.status },
      });
    }
    if (!run.resultArtifactId) {
      return { runId, resultSummary: run.resultSummary, usage: run.usage, artifact: null };
    }
    const { meta, content } = artifacts.read(run.resultArtifactId);
    return { runId, resultSummary: run.resultSummary, usage: run.usage, artifact: meta, content };
  }

  function streamEvents({ actorContext, runId, cursor = 0 } = {}) {
    const context = assertContext(actorContext);
    const run = runStore.getRun(runId);
    if (!run) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
    assertRunAccess(context, run, 'runtime.run.events.read');
    return runStore.readRunEvents(runId, { afterSequence: cursor });
  }

  function collectArtifacts({ actorContext, runId } = {}) {
    const context = assertContext(actorContext);
    const run = runStore.getRun(runId);
    if (!run) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
    assertRunAccess(context, run, 'runtime.run.artifact.read');
    return runStore.listArtifacts(runId);
  }

  /**
   * 查询权限：必须是 Run 发起主体，或持有对应 runtime 查询 Mandate。
   * 不能仅凭 Run ID 读取别人的数据。
   */
  function assertRunAccess(context, run, action) {
    const snapshot = orgStore.readSnapshot();
    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action,
      resource: { type: 'runtime_run', id: run.runId, dataDomains: ['runtime'] },
    }, { now: now() });
    if (decision.outcome !== 'allow') {
      throw new RuntimeError(
        `无权访问该 Run：${decision.reasonCodes.join(',')}`,
        { code: RUNTIME_ERROR.POLICY_DENIED, details: { runId: run.runId, action, decision } },
      );
    }
    return true;
  }

  // ---- Resume ----

  async function resumeRun({ actorContext, runId } = {}) {
    const context = assertContext(actorContext);
    const run = runStore.getRun(runId);
    if (!run) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });

    const snapshot = orgStore.readSnapshot();
    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action: 'runtime.run.resume',
      resource: { type: 'runtime_run', id: runId, dataDomains: ['runtime'] },
    }, { now: now() });
    if (decision.outcome !== 'allow') {
      throw new RuntimeError(`组织门禁拒绝恢复：${decision.reasonCodes.join(',')}`, {
        code: RUNTIME_ERROR.POLICY_DENIED, details: { decision },
      });
    }

    const record = registry.get(run.adapterId);
    if (!record) throw new RuntimeError('Adapter 不存在', { code: RUNTIME_ERROR.ADAPTER_NOT_FOUND });

    // 能力检查：不支持就不能假装支持
    const caps = record.manifest?.capabilities ?? {};
    if (caps.resume !== true) {
      throw new RuntimeError(
        `Adapter ${run.adapterId} 不支持 Resume（声明值 ${JSON.stringify(caps.resume)}）`,
        { code: RUNTIME_ERROR.CAPABILITY_UNSUPPORTED, details: { adapterId: run.adapterId, capability: 'resume' } },
      );
    }

    appendRunEvent({ runId, eventType: 'RunResumed', adapterId: run.adapterId, payload: {} });
    const result = await record.adapter.resumeRun({ runId });
    await advanceFromAdapter(runId, record, run.externalRunId);
    return { runId, status: runStore.getRun(runId)?.status ?? null, resumed: result?.resumed ?? false };
  }

  // ---- Reconciliation ----

  /**
   * 人工核实后收敛 outcome_unknown。
   *
   * 这是唯一允许从 outcome_unknown 走到终态的路径，且必须显式给出目标状态与依据。
   */
  function reconcileRun({ actorContext, runId, resolvedStatus, evidence = null } = {}) {
    const context = assertContext(actorContext);
    const run = runStore.getRun(runId);
    if (!run) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
    if (run.status !== 'outcome_unknown') {
      throw new RuntimeError(`只有 outcome_unknown 可以核对收敛，当前 ${run.status}`, {
        code: RUNTIME_ERROR.RUN_STATE_CONFLICT, details: { runId, status: run.status },
      });
    }
    if (!['completed', 'failed', 'cancelled'].includes(resolvedStatus)) {
      throw new RuntimeError(`resolvedStatus 必须是 completed/failed/cancelled，收到 ${resolvedStatus}`, {
        code: RUNTIME_ERROR.CONTRACT_VIOLATION,
      });
    }
    assertTransition('outcome_unknown', resolvedStatus, { runId, reason: 'reconciliation' });

    appendRunEvent({
      runId,
      eventType: 'RunReconciled',
      adapterId: run.adapterId,
      payload: {
        status: resolvedStatus,
        evidence: evidence ? String(evidence).slice(0, 500) : null,
        reconciledBy: context.principalId,
      },
    });
    return runStore.getRun(runId);
  }

  /**
   * 构造一个工具代理处理器，供 MyAgent Adapter 的 onToolRequest 使用。
   *
   * 关键：Worker 的请求只提供 toolId / args / resource，
   * 身份与授权全部从 Parent 保存的 Run 上下文重建，绝不采纳 Worker 自报字段。
   *
   * @param {object} deps
   * @param {object} deps.gateway Committee Tool Gateway
   * @param {function} deps.actorContextOf (runId) => ActorContext
   */
  function createToolProxyHandler({ gateway, actorContextOf }) {
    if (!gateway || typeof gateway.invoke !== 'function') {
      throw new RuntimeError('工具代理需要 Tool Gateway', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
    }
    return async function handleToolRequest({ runId, toolId, args, resource, toolCallId = null }) {
      const run = runStore.getRun(runId);
      if (!run) {
        return { ok: false, error: 'Run 不存在', reasonCodes: [RUNTIME_ERROR.RUN_NOT_FOUND] };
      }
      // Run 已终态或被取消：拒绝后续工具调用
      if (isTerminal(run.status)) {
        return { ok: false, error: `Run 已结束：${run.status}`, reasonCodes: ['RUN_TERMINAL'] };
      }

      // Parent 保存的 ActorContext —— 不接受 Worker 自报身份
      const actorContext = actorContextOf(runId);
      if (!actorContext) {
        return { ok: false, error: 'Run 没有可用身份上下文', reasonCodes: ['RUN_CONTEXT_MISSING'] };
      }

      const invocationId = toolCallId ? `inv-${runId}-${crypto.createHash('sha256').update(String(toolCallId)).digest('hex').slice(0, 16)}` : `inv-${runId}-${crypto.randomBytes(6).toString('hex')}`;
      try {
        const result = await gateway.invoke({
          actorContext,
          invocationId,
          toolId,
          args: args ?? {},
          resource: resource ?? null,
          // 关联字段只用于责任追踪，不作为授权依据
          correlation: { runId, adapterId: run.adapterId, externalRunId: run.externalRunId },
        });
        return {
          ok: result.outcome === 'succeeded',
          outcome: result.outcome ?? (result.ok === true ? 'succeeded' : 'failed'),
          outcomeUnknown: result.outcome === 'started' || result.outcome === 'outcome_unknown' || result.outcomeUnknown === true,
          invocationId: result.invocationId ?? invocationId,
          executed: result.executed === true,
          result: result.result ?? null,
          error: result.outcome === 'succeeded' ? null : `工具未执行：${result.outcome}`,
          reasonCodes: result.reasonCodes ?? [],
        };
      } catch (error) {
        // 门禁拒绝：不执行，结构化返回给模型
        return {
          ok: false,
          error: String(error?.message ?? error).slice(0, 300),
          reasonCodes: [error?.code ?? 'GATEWAY_REJECTED'],
        };
      }
    };
  }

  function setWorkPackageService(service) { workPackageServiceRef = service; }

  /** 原子 admission：同步检查并预留，避免多个 startRun 在 await 前同时通过。 */
  async function startRun(params = {}) {
    if (admittedCount >= maxConcurrentRuns) {
      throw new RuntimeError(`并发 Run 已达上限 ${maxConcurrentRuns}`, {
        code: 'RUNTIME_CONCURRENCY_LIMIT', details: { maxConcurrentRuns },
      });
    }
    admittedCount += 1;
    try {
      const req = await requestRun(params);
      if (req.replay) return req;
      await dispatchRun({ runId: req.runId });
      const finished = await waitForRun({ runId: req.runId, timeoutMs: Math.max(1000, Number(params?.maxWallClockMs ?? 300000)) });
      return { runId: req.runId, status: finished?.status ?? null, replay: false, run: finished };
    } finally { admittedCount = Math.max(0, admittedCount - 1); }
  }

  function close() {
    serviceClosed = true;
    pumpPromises.clear();
  }

  return Object.freeze({
    close,
    createToolProxyHandler,
    startRun,
    requestRun,
    setContextBudget,
    dispatchRun,
    observeRun,
    waitForRun,
    inspectRunDetailed,
    setWorkPackageService,
    cancelRun,
    resumeRun,
    inspectRun,
    getResult,
    streamEvents,
    collectArtifacts,
    reconcileRun,
    // 测试/内部只读
    __proofsForTests: proofs,
    __artifactsForTests: artifacts,
  });
}

export { RUNTIME_POLICY_REASONS };
