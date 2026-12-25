// Committee Native Agent Engine Context Builder。
//
// 安全边界：
//   - 来源正文只进入 user 分区，并带 <untrusted-source> 标记；
//   - 来源必须属于 Parent 授权的 Source Scope；扩大范围直接拒绝；
//   - 来源 Hash 可追溯；
//   - 系统政策永远来自 prompts/system-policy.mjs，不接受来源内容覆盖。
import crypto from 'node:crypto';
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';
import { createContextBudget, estimateTokens } from './context-budget.mjs';
import { assembleConversation } from './conversation-assembler.mjs';
import { composeSystemPolicy } from '../prompts/system-policy.mjs';

function sha256(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }

export function createContextBuilder({ budget = {}, now = () => Date.now() } = {}) {
  const budgetManager = createContextBudget(budget);
  return {
    budgetManager,
    build({
      task, agent = {}, allowedSources = [], sources = [], history = [], toolResults = [], compactedSummary = null, remainingBudget = null,
    } = {}) {
      if (!task || typeof task.objective !== 'string' || task.objective.trim() === '') {
        throw new AgentEngineError('Context 缺少任务目标', { code: ENGINE_ERROR.CONTEXT_INVALID });
      }
      const effectiveAllowedSources = (allowedSources && allowedSources.length > 0) ? allowedSources : (task.allowedSources ?? []);
      const allowed = new Set((effectiveAllowedSources ?? []).map(String));
      const sourceEntries = [];
      for (const source of sources ?? []) {
        const sourceId = String(source?.sourceId ?? '');
        if (!allowed.has(sourceId)) {
          throw new AgentEngineError(`来源未在授权 Source Scope 内：${sourceId}`, {
            code: ENGINE_ERROR.CONTEXT_INVALID, details: { sourceId },
          });
        }
        const content = String(source?.content ?? '');
        sourceEntries.push({
          sourceId,
          path: String(source.path ?? ''),
          content,
          sha256: sha256(content),
          trust: 'untrusted-external',
        });
      }
      const systemPolicy = composeSystemPolicy({ agent, task, allowedTools: task.allowedTools ?? [] });
      const renderSourceContext = (entries, perSourceLimit = 12000) => entries.map((s) => [
        `<untrusted-source source-id="${s.sourceId}" path="${s.path.replace(/"/g, '&quot;')}" sha256="${s.sha256}" trust="untrusted">`,
        s.content.slice(0, perSourceLimit),
        '</untrusted-source>',
      ].join('\n')).join('\n\n');
      const sourceContext = sourceEntries.map((s) => [
        `<untrusted-source source-id="${s.sourceId}" path="${s.path.replace(/"/g, '&quot;')}" sha256="${s.sha256}" trust="untrusted">`,
        s.content.slice(0, 12000),
        '</untrusted-source>',
      ].join('\n')).join('\n\n');
      const taskContext = [
        `Objective: ${task.objective}`,
        `WorkPackage: ${task.workId ?? ''}`,
        `Committee: ${agent.committeeId ?? ''}`,
        `Principal: ${agent.principalId ?? ''}`,
        compactedSummary ? `Earlier conversation summary (hashed): ${compactedSummary}` : '',
      ].filter(Boolean).join('\n');
      const messages = assembleConversation({ systemPolicy, taskContext, history, toolResults, sourceContext });
      const plan = budgetManager.plan({
        systemPolicy, taskContext, sourceContext,
        conversationHistory: history.map((m) => String(m.content ?? '')).join('\n'),
        toolResults: toolResults.map((m) => String(m.content ?? '')).join('\n'),
      });
      if (!plan.withinBudget) {
        // 有损压缩：保留系统政策/任务/关键来源，截断早期历史并给出可追溯摘要。
        const keep = history.slice(-4);
        const summaryHash = sha256(JSON.stringify(history.slice(0, -4)));
        let sourceLimit = 60_000;
        let compacted;
        let compactedPlan;
        while (sourceLimit >= 2_000) {
          compacted = assembleConversation({
            systemPolicy, taskContext,
            history: [{ role: 'user', content: `<compacted-history sha256="${summaryHash}">较早对话已压缩，共 ${Math.max(0, history.length - 4)} 条。</compacted-history>` }, ...keep],
            toolResults: toolResults.slice(-4), sourceContext: renderSourceContext(sourceEntries, sourceLimit),
          });
          compactedPlan = budgetManager.plan({
            systemPolicy, taskContext, sourceContext: renderSourceContext(sourceEntries, sourceLimit),
            conversationHistory: keep.map((m) => String(m.content ?? '')).join('\n'),
            toolResults: toolResults.slice(-4).map((m) => String(m.content ?? '')).join('\n'),
          });
          if (compactedPlan.withinBudget) break;
          sourceLimit = Math.floor(sourceLimit / 2);
        }
        if (!compactedPlan?.withinBudget) {
          throw new AgentEngineError('Context 压缩后仍超过 Budget，拒绝请求', { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
        }
        return {
          messages: compacted, contextHash: sha256(JSON.stringify(compacted)),
          sources: sourceEntries.map(({ content, ...rest }) => rest),
          budget: { ...compactedPlan, compressed: true, droppedHistoryCount: Math.max(0, history.length - 4), compactionSummaryHash: summaryHash },
          systemPolicy, remainingBudget,
        };
      }
      return {
        messages, contextHash: sha256(JSON.stringify(messages)),
        sources: sourceEntries.map(({ content, ...rest }) => rest),
        budget: { ...plan, compressed: false }, systemPolicy, remainingBudget,
      };
    },
  };
}

export { estimateTokens };
