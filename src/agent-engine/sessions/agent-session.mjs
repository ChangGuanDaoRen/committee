// Agent Session 领域对象：Session 与 Runtime Run 分离。
import crypto from 'node:crypto';

export const SESSION_STATUSES = Object.freeze(['active', 'completed', 'failed', 'cancelled', 'outcome_unknown']);

export function createAgentSession({
  sessionId = `session-${crypto.randomBytes(8).toString('hex')}`,
  agentPrincipalId, committeeId, projectId = null, workId = null,
  contextManifestRef = null, now = () => Date.now(),
} = {}) {
  if (!agentPrincipalId) throw new Error('AgentSession 需要 agentPrincipalId');
  if (!committeeId) throw new Error('AgentSession 需要 committeeId');
  return {
    sessionId, agentPrincipalId, committeeId, projectId, workId,
    status: 'active', currentRunId: null, contextManifestRef,
    sessionVersion: 1, lastCheckpointId: null,
    createdAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(),
  };
}
