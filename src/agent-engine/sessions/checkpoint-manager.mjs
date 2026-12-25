// Checkpoint Manager：保存与安全恢复规则。
//
// 规则（POC-12.3）：
//   - 未派发模型请求可安全继续；
//   - 已派发但结果未知的模型请求不得自动重发；
//   - 已完成工具调用不得自动重复执行；
//   - 不可确认结果的工具调用保持 UNKNOWN；
//   - 已取消 Run 不允许继续；
//   - Hash/Engine Build 不匹配拒绝恢复。
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

export function createCheckpointManager({ store, engineBuildHash = null } = {}) {
  if (!store) throw new AgentEngineError('CheckpointManager 需要 Session Store', { code: ENGINE_ERROR.CHECKPOINT_INVALID });
  return {
    save(input) { return store.saveCheckpoint({ ...input, engineBuildHash: input.engineBuildHash ?? engineBuildHash }); },
    latest(sessionId) { return store.latestCheckpoint(sessionId); },
    /**
     * 评估能否恢复。不自动执行任何副作用。
     * @returns {{canResume:boolean, mode:'fresh'|'resume'|'quarantine', reasons:string[], checkpoint?:object}}
     */
    evaluate({ sessionId, runStatus, conversationHash = null } = {}) {
      const checkpoint = store.latestCheckpoint(sessionId);
      if (!checkpoint) return { canResume: false, mode: 'fresh', reasons: ['NO_CHECKPOINT'] };
      const reasons = [];
      if (['cancelled', 'completed', 'failed'].includes(runStatus)) reasons.push(`RUN_${String(runStatus).toUpperCase()}`);
      if (checkpoint.engineBuildHash && engineBuildHash && checkpoint.engineBuildHash !== engineBuildHash) reasons.push('ENGINE_BUILD_MISMATCH');
      if (conversationHash && checkpoint.conversationHash && checkpoint.conversationHash !== conversationHash) reasons.push('CONVERSATION_HASH_MISMATCH');
      if (checkpoint.unsettledRequestIds.length > 0) reasons.push('UNSETTLED_MODEL_REQUESTS');
      if (checkpoint.state === 'outcome_unknown') reasons.push('CHECKPOINT_OUTCOME_UNKNOWN');
      if (reasons.length > 0) return { canResume: false, mode: 'quarantine', reasons, checkpoint };
      return { canResume: true, mode: 'resume', reasons: [], checkpoint };
    },
    /** 已完成工具调用集合，用于避免重复执行。 */
    completedToolCallIds(sessionId) {
      const checkpoint = store.latestCheckpoint(sessionId);
      return new Set(checkpoint?.completedToolCallIds ?? []);
    },
  };
}
