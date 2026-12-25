// Agent Engine 的统一 Model Client 接口。
//
// Worker 内实现只通过 Bridge 请求 Host Model Broker；不直接访问网络。
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

export function createModelClient({ generate, abort, getCapabilities } = {}) {
  if (typeof generate !== 'function') throw new AgentEngineError('ModelClient 需要 generate', { code: ENGINE_ERROR.MODEL_FAILED });
  return Object.freeze({
    generate: async (request) => {
      try { return await generate(request); }
      catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw new AgentEngineError('模型请求被取消', { code: ENGINE_ERROR.CANCELLED, cause: error });
        throw error;
      }
    },
    abort: typeof abort === 'function' ? abort : () => {},
    getCapabilities: typeof getCapabilities === 'function' ? getCapabilities : () => ({ provider: 'unknown', structuredOutput: false }),
  });
}

/** Worker 侧：把请求转成 Bridge model.request。 */
export function createBridgeModelClient({ request, providerId, defaultMaxOutputTokens = 1024 } = {}) {
  return createModelClient({
    async generate({ messages, maxOutputTokens = defaultMaxOutputTokens, requestId = null }) {
      const result = await request('bridge.model.request', { providerId, messages, maxOutputTokens, requestId }, 30000, requestId);
      if (!result || result.ok !== true) {
        const err = new AgentEngineError(String(result?.error ?? '模型请求失败'), { code: result?.errorCode ?? ENGINE_ERROR.MODEL_FAILED });
        throw err;
      }
      return result.response;
    },
    getCapabilities: () => ({ provider: providerId, structuredOutput: false }),
  });
}
