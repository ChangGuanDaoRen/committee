// my-agent 资产映射（POC-06）。
//
// my-agent 是现有 Agent Runtime 与工具基础设施，**不是待整体搬迁的旧组织系统**。
// 这里只建立映射建议，不导入、不复制、不修改。

/**
 * 资产映射表。
 *
 * status:
 *   map_only      —— 只建立映射，不迁移
 *   keep_external —— 保留在 my-agent，Committee 通过 Adapter 访问
 *   exclude       —— 明确不迁移
 *   evaluate      —— 需逐项评估，本阶段不接
 */
export const MY_AGENT_ASSET_MAP = Object.freeze([
  {
    asset: 'Agent Profiles',
    target: 'Principal / Membership',
    status: 'map_only',
    note: '参考映射，不自动导入；Principal 必须重新登记',
  },
  {
    asset: 'Agent Runtime',
    target: 'Runtime Adapter',
    status: 'keep_external',
    note: '保留现有 my-agent Adapter，不改动 my-agent',
  },
  {
    asset: 'Tools',
    target: 'Tool Registry',
    status: 'evaluate',
    note: '逐项评估；当前只接模拟工具，不接真实工具',
  },
  {
    asset: 'MCP Config',
    target: 'Tool Adapter / MCP Connector',
    status: 'exclude',
    note: '不复制密钥；MCP 接入需单独批准',
  },
  {
    asset: 'Model Config',
    target: 'Model Provider',
    status: 'exclude',
    note: '不复制 API Key；模型凭据由 my-agent 本地配置持有',
  },
  {
    asset: 'Run History',
    target: 'Runtime Run / Archive Reference',
    status: 'map_only',
    note: '只建立映射，不搬迁历史 Run',
  },
  {
    asset: 'Knowledge / Memory',
    target: 'Knowledge Domain',
    status: 'map_only',
    note: '只建立映射，不导入；需人工审阅后逐条迁移',
  },
  {
    asset: 'Permissions',
    target: 'Mandate / Technical Policy',
    status: 'evaluate',
    note: '必须重新映射为 Mandate，不照搬旧权限档位',
  },
  {
    asset: 'Session Data',
    target: '不迁移',
    status: 'exclude',
    note: '敏感运行态数据，默认排除',
  },
]);

/** my-agent 路径片段 → 资产类别建议。 */
const MY_AGENT_PATH_RULES = Object.freeze([
  { test: (p) => /(^|[\\/])members([\\/]|$)/i.test(p), asset: 'Agent Profiles', status: 'map_only' },
  { test: (p) => /(^|[\\/])runs([\\/]|$)/i.test(p), asset: 'Run History', status: 'map_only' },
  { test: (p) => /(^|[\\/])sessions([\\/]|$)/i.test(p), asset: 'Session Data', status: 'exclude' },
  { test: (p) => /(^|[\\/])memory([\\/]|$)/i.test(p), asset: 'Knowledge / Memory', status: 'map_only' },
  { test: (p) => /(^|[\\/])tools([\\/]|$)/i.test(p), asset: 'Tools', status: 'evaluate' },
  { test: (p) => /(^|[\\/])mcp/i.test(p), asset: 'MCP Config', status: 'exclude' },
  { test: (p) => /models?\.json$/i.test(p), asset: 'Model Config', status: 'exclude' },
  { test: (p) => /(^|[\\/])kernel([\\/]|$)/i.test(p), asset: 'Agent Runtime', status: 'keep_external' },
  { test: (p) => /(^|[\\/])server([\\/]|$)/i.test(p), asset: 'Agent Runtime', status: 'keep_external' },
]);

/**
 * 给一个 my-agent 文件条目建议资产映射。
 */
export function mapMyAgentEntry(entry) {
  const relPath = String(entry.relPath ?? '');
  for (const rule of MY_AGENT_PATH_RULES) {
    if (rule.test(relPath)) {
      const mapped = MY_AGENT_ASSET_MAP.find((m) => m.asset === rule.asset);
      return {
        asset: rule.asset,
        target: mapped?.target ?? null,
        status: rule.status,
        note: mapped?.note ?? '',
        requiresHumanReview: rule.status !== 'exclude',
      };
    }
  }
  return {
    asset: null,
    target: null,
    status: 'evaluate',
    note: '未识别的路径，需人工判断',
    requiresHumanReview: true,
  };
}

/** 列出资产映射表（供 UI 展示）。 */
export function listAssetMap() {
  return MY_AGENT_ASSET_MAP.map((m) => ({ ...m }));
}
