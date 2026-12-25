// Turn Controller：把一次模型请求 + 响应 + action 解析组织成 Turn。
import { normalizeModelResponse } from '../model/model-response-normalizer.mjs';
import { parseAction } from '../model/structured-output-parser.mjs';

export function createTurnController({ now = () => Date.now() } = {}) {
  return {
    async runTurn({ turn, modelClient, messages, maxOutputTokens, signal, requestId = null }) {
      const startedAt = now();
      const raw = await modelClient.generate({ messages, maxOutputTokens, signal, turn, requestId });
      const response = normalizeModelResponse(raw);
      let action;
      try { action = parseAction(response.text); }
      catch (error) {
        return {
          turn, startedAt, completedAt: now(), response, action: { type: 'error', errorCode: error.code ?? 'AGENT_ACTION_INVALID', message: String(error.message).slice(0, 500) },
          parseError: true,
        };
      }
      return { turn, startedAt, completedAt: now(), response, action, parseError: false };
    },
  };
}
