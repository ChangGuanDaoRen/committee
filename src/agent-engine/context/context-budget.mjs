// Context Budget Manager。
//
// 明确区分 estimated（本引擎保守估算）与 provider_reported（Provider 返回）。
// 不使用「字符数 / 4 就是 Token 数」的伪精确说法：这里按 UTF-8 字节 / 3 保守估算，
// 并在输出中标注 source='estimated'。
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  maxContextBytes: 256 * 1024,
  maxInputTokens: 32000,
  maxOutputTokens: 4096,
  reserveForOutput: 4096,
});

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') / 3);
}

export function createContextBudget(overrides = {}) {
  const cfg = { ...DEFAULT_CONTEXT_BUDGET, ...(overrides ?? {}) };
  for (const [key, value] of Object.entries(cfg)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new AgentEngineError(`Context Budget ${key} 必须是非负整数`, { code: ENGINE_ERROR.CONTEXT_INVALID });
    }
  }
  return Object.freeze({
    ...cfg,
    /** 计算分区用量；超限时优先裁剪 conversation / toolResults。 */
    plan(sections) {
      const normalized = Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, String(v ?? '')]));
      const usage = Object.fromEntries(Object.entries(normalized).map(([k, v]) => [k, {
        bytes: Buffer.byteLength(v, 'utf8'), estimatedTokens: estimateTokens(v), source: 'estimated',
      }]));
      const totalBytes = Object.values(usage).reduce((n, x) => n + x.bytes, 0);
      const totalTokens = Object.values(usage).reduce((n, x) => n + x.estimatedTokens, 0);
      return { usage, totalBytes, totalTokens, maxContextBytes: cfg.maxContextBytes, maxInputTokens: cfg.maxInputTokens, withinBudget: totalBytes <= cfg.maxContextBytes && totalTokens + cfg.reserveForOutput <= cfg.maxInputTokens };
    },
  });
}
