// Agent 侧工具目录：只是「可见工具」快照，不是授权来源。
// 真正授权由 Host Tool Gateway 在每次调用时重新判断。
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

export function createAgentToolRegistry({ tools = [] } = {}) {
  const allowed = new Map();
  for (const tool of tools) {
    if (!tool || typeof tool.toolId !== 'string' || tool.toolId === '') continue;
    allowed.set(tool.toolId, Object.freeze({
      toolId: tool.toolId,
      description: String(tool.description ?? '').slice(0, 500),
      riskLevel: tool.riskLevel ?? 'low',
    }));
  }
  return Object.freeze({
    list() { return [...allowed.values()]; },
    has(toolId) { return allowed.has(String(toolId)); },
    require(toolId) {
      const tool = allowed.get(String(toolId));
      if (!tool) throw new AgentEngineError(`工具不在 Agent 可见范围内：${toolId}`, { code: ENGINE_ERROR.TOOL_NOT_ALLOWED });
      return tool;
    },
    /** 只允许 Parent 注入的 registry；模型不能添加工具。 */
    snapshot() { return this.list(); },
  });
}
