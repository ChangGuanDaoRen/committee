// Checkpoint Manager（POC-12.4）：保存与真实恢复判定。
//
// 规则：
//   - 未派发模型请求可继续；
//   - 已派发但结果未知的模型请求禁止重发；
//   - 已完成工具调用使用原 Invocation 结果，不重复执行；
//   - UNKNOWN 工具调用 Quarantine；
//   - 已取消 Run 不允许继续；
//   - Hash / Engine Build / Deadline 不匹配拒绝恢复。
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

export function createCheckpointManager({ store, engineBuildHash = null, now = () => Date.now() } = {}) {
  if (!store) throw new AgentEngineError('CheckpointManager 需要 Session Store', { code: ENGINE_ERROR.CHECKPOINT_INVALID });

  function loadCheckpoint(sessionId, checkpointId = null) {
    return checkpointId ? store.getCheckpoint(checkpointId) : store.latestCheckpoint(sessionId);
  }

  function validateCheckpoint(checkpoint, { runStatus = null, conversationHash = null, manifestHash = null, deadlineAt = null, engineBuild = engineBuildHash } = {}) {
    const reasons = [];
    if (!checkpoint) return { ok: false, reasons: ['NO_CHECKPOINT'] };
    if (checkpoint.schemaVersion !== 2) reasons.push('CHECKPOINT_SCHEMA_UNSUPPORTED');
    if (['cancelled', 'completed', 'failed'].includes(runStatus)) reasons.push(`RUN_${String(runStatus).toUpperCase()}`);
    if (checkpoint.engineBuildHash && engineBuild && checkpoint.engineBuildHash !== engineBuild) reasons.push('ENGINE_BUILD_MISMATCH');
    if (conversationHash && checkpoint.conversationHash && checkpoint.conversationHash !== conversationHash) reasons.push('CONVERSATION_HASH_MISMATCH');
    if (manifestHash && checkpoint.contextManifestHash && checkpoint.contextManifestHash !== manifestHash) reasons.push('CONTEXT_MANIFEST_MISMATCH');
    if (deadlineAt !== null && checkpoint.deadlineAt !== null && checkpoint.deadlineAt <= now()) reasons.push('DEADLINE_EXPIRED');
    if ((checkpoint.unsettledRequestIds ?? []).length > 0) reasons.push('UNSETTLED_MODEL_REQUESTS');
    if ((checkpoint.pendingToolInvocationIds ?? []).length > 0) reasons.push('PENDING_TOOL_INVOCATIONS');
    if (checkpoint.state === 'outcome_unknown') reasons.push('CHECKPOINT_OUTCOME_UNKNOWN');
    if (['completed', 'failed', 'cancelled'].includes(checkpoint.state)) reasons.push('CHECKPOINT_TERMINAL');
    return { ok: reasons.length === 0, reasons };
  }

  function restoreSession({ sessionId, runStatus = null, engineBuild = engineBuildHash, conversationHash = null, manifestHash = null, deadlineAt = null } = {}) {
    const checkpoint = loadCheckpoint(sessionId);
    const validation = validateCheckpoint(checkpoint, { runStatus, engineBuild, conversationHash, manifestHash, deadlineAt });
    if (!checkpoint) return { mode: 'fresh', canResume: false, reasons: ['NO_CHECKPOINT'], checkpoint: null };
    if (!validation.ok) return { mode: 'quarantine', canResume: false, reasons: validation.reasons, checkpoint };
    if (!checkpoint.conversationSnapshot) return { mode: 'quarantine', canResume: false, reasons: ['NO_CONVERSATION_SNAPSHOT'], checkpoint };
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
        toolResults: checkpoint.toolResults,
        settledModelRequestIds: checkpoint.settledModelRequestIds,
        budget: checkpoint.budgetSnapshot,
        deadlineAt: checkpoint.deadlineAt,
        engineBuildHash: checkpoint.engineBuildHash,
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
    evaluate({ sessionId, runStatus, conversationHash = null } = {}) {
      const result = restoreSession({ sessionId, runStatus, conversationHash });
      return { canResume: result.canResume, mode: result.mode, reasons: result.reasons, checkpoint: result.checkpoint };
    },
    completedToolCallIds(sessionId) {
      const checkpoint = store.latestCheckpoint(sessionId);
      return new Set(checkpoint?.completedToolCallIds ?? []);
    },
  };
}
