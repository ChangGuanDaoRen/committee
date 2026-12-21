// System & Integrity 视图（POC-06）。

import { el, replace, kvList, loading, errorBox, badge } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'System & Integrity' }), modeBanner(state.mode), loading()]);

  try {
    const status = await api.get('/api/v1/status');
    let dashboard = null;
    if (status.authenticated) {
      try { dashboard = await api.get('/api/v1/dashboard'); } catch { /* 未登录或无权 */ }
    }

    const nodes = [
      el('h2', { textContent: 'System & Integrity' }),
      modeBanner(state.mode),
    ];

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: '软件版本' }),
      kvList([
        ['Committee 版本', status.version],
        ['Node', status.node],
        ['运行模式', status.mode],
        ['生产锁定', status.productionLocked ? 'YES' : 'no'],
        ['测试模式', status.testOnly ? 'YES' : 'no'],
        ['Org DB schema', status.meta.dbSchemaVersion],
        ['Event schema', status.meta.eventSchemaVersion],
        ['Action Catalog', status.meta.actionCatalogVersion],
        ['Policy', status.meta.policyVersion],
        ['Run DB schema', status.meta.runDbSchemaVersion],
        ['Knowledge DB schema', status.meta.knowledgeDbSchemaVersion],
        ['候选规则数', status.meta.governanceRuleCount],
      ]),
    ]));

    if (dashboard) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '完整性' }),
        kvList([
          ['Org Store', dashboard.integrity.ok ? 'ok' : 'FAILED'],
          ['不变量', dashboard.integrity.invariants ? 'ok' : 'FAILED'],
          ['投影一致', dashboard.integrity.projection ? 'ok' : 'FAILED'],
        ]),
      ]));
    }

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: '安全边界（本阶段未实现）' }),
      el('ul', {}, [
        el('li', { textContent: '真实 Root 身份与凭据：未配置。' }),
        el('li', { textContent: '正式治理规则：未激活（候选规则仅 test_only）。' }),
        el('li', { textContent: 'Worker OS 级隔离：仍未实现。' }),
        el('li', { textContent: '数据静态加密：未实现（SQLite 与 Blob 均为明文）。' }),
        el('li', { textContent: '真实数据导入：未实现（只有 dry-run 计划）。' }),
        el('li', { textContent: '同进程任意代码执行：仍可绕过模块级门禁（HTTP Server 不解决此问题）。' }),
      ]),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'System & Integrity' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
