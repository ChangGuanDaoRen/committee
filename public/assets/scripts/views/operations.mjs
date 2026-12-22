// Operations Center 视图（POC-09）。
//
// 只展示服务端返回的状态。所有操作走 API 与权限门禁。
// 不暴露 Docker 原始命令、宿主机路径、密钥或凭据。

import { el, replace, kvList, loading, errorBox } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

const STATUS_CLASS = {
  completed: 'status-ok',
  running: 'status-warn',
  requested: 'status-warn',
  failed: 'status-fail',
  cancelled: 'status-locked',
  outcome_unknown: 'status-unknown',
  pending: 'status-warn',
  claimed: 'status-warn',
  dispatching: 'status-warn',
  delivered: 'status-ok',
  acknowledged: 'status-ok',
  blocked: 'status-fail',
  retryable: 'status-warn',
  dead_letter: 'status-fail',
};

function badge(status) {
  return el('span', {
    className: `status-badge ${STATUS_CLASS[status] ?? ''}`,
    textContent: status,
  });
}

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Operations Center' }), modeBanner(state.mode), loading()]);

  try {
    const status = await api.get('/api/v1/status');
    const nodes = [el('h2', { textContent: 'Operations Center' }), modeBanner(state.mode)];

    if (!status.authenticated) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '需要登录' }),
        el('p', { textContent: '运维视图需要先登录。' }),
      ]));
      replace(container, nodes);
      return;
    }

    // ---- Sandbox ----
    let sandbox = null;
    try { sandbox = await api.get('/api/v1/operations/sandbox'); } catch { /* 忽略 */ }
    if (sandbox) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: 'Sandbox Operations' }),
        kvList([
          ['Docker 可用', sandbox.docker?.available ? 'YES' : 'NO'],
          ['Docker 版本', sandbox.docker?.engineVersion ?? '—'],
          ['OS 隔离可用', sandbox.docker?.osIsolationAvailable ? 'YES' : 'NO'],
          ['结论', sandbox.docker?.verdict ?? '—'],
          ['Worker 容器化', sandbox.workerContainerized ?? '—'],
        ]),
        el('p', { className: 'hint', textContent: sandbox.note ?? '' }),
      ]));
    }

    // ---- Runtime ----
    let committees = [];
    try { committees = (await api.get('/api/v1/organization/committees')).committees ?? []; } catch { /* 忽略 */ }
    const committeeId = committees[0]?.committeeId;

    let runtime = null;
    if (committeeId) {
      try {
        runtime = await api.get(`/api/v1/operations/runtime?committeeId=${encodeURIComponent(committeeId)}`);
      } catch { /* 无权限或未选委员会 */ }
    }

    if (runtime) {
      const runRows = (runtime.runs ?? []).map((r) => el('div', { className: 'check-item' }, [
        el('div', { className: 'check-head' }, [
          badge(r.status),
          el('code', { textContent: r.runId }),
          el('span', { textContent: r.adapterId ?? '' }),
        ]),
        el('p', { className: 'check-time', textContent: `创建 ${r.createdAt}` }),
      ]));
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: 'Runtime Operations' }),
        kvList(Object.entries(runtime.counts ?? {}).map(([k, v]) => [k, String(v)])),
        runRows.length > 0
          ? el('div', { className: 'check-list' }, runRows)
          : el('p', { textContent: '当前没有 Run。' }),
      ]));

      const obRows = (runtime.outbox ?? []).map((o) => el('div', { className: 'check-item' }, [
        el('div', { className: 'check-head' }, [
          badge(o.state),
          el('code', { textContent: o.commandId }),
        ]),
        el('p', { className: 'check-evidence', textContent: `run=${o.runId} attempts=${o.attempts}${o.containerId ? ` container=${o.containerId}` : ''}` }),
        o.lastError ? el('p', { className: 'check-reason', textContent: o.lastError }) : null,
      ].filter(Boolean)));

      if (obRows.length > 0) {
        nodes.push(el('div', { className: 'card' }, [
          el('h3', { textContent: 'Outbox 状态' }),
          el('div', { className: 'check-list' }, obRows),
        ]));
      }
    }

    // ---- Recovery ----
    let recovery = null;
    try { recovery = await api.get('/api/v1/operations/recovery'); } catch { /* 忽略 */ }
    if (recovery) {
      if (recovery.available === false) {
        nodes.push(el('div', { className: 'card' }, [
          el('h3', { textContent: 'Recovery Operations' }),
          el('p', { textContent: recovery.reason ?? '不可用' }),
        ]));
      } else {
        nodes.push(el('div', { className: 'card' }, [
          el('h3', { textContent: 'Recovery Operations' }),
          kvList(Object.entries(recovery.counts ?? {}).map(([k, v]) => [k, String(v)])),
          (recovery.counts?.outcomeUnknown ?? 0) > 0
            ? el('p', {
              className: 'hint',
              textContent: 'outcome_unknown 的 Run 不会被自动重试：执行结果不确定，必须人工核实。',
            })
            : null,
        ].filter(Boolean)));
      }
    }

    // ---- 完整性 ----
    let integrity = null;
    try { integrity = await api.get('/api/v1/operations/integrity'); } catch { /* 忽略 */ }
    if (integrity) {
      if (integrity.available === false) {
        nodes.push(el('div', { className: 'card' }, [
          el('h3', { textContent: '完整性审计' }),
          el('p', { textContent: integrity.reason ?? '不可用' }),
        ]));
      } else {
        const findings = (integrity.findings ?? []).slice(0, 20).map((f) => el('li', {
          textContent: `[${f.level}] ${f.domain}/${f.code}：${f.message}`,
        }));
        nodes.push(el('div', { className: 'card' }, [
          el('h3', { textContent: '完整性审计' }),
          kvList([
            ['结论', integrity.ok ? '通过' : `发现 ${integrity.errorCount} 个错误`],
            ['错误数', String(integrity.errorCount)],
            ['警告数', String(integrity.warnCount)],
            ['是否修复', integrity.repaired ? 'YES（不应发生）' : '否（只报告）'],
          ]),
          findings.length > 0 ? el('ul', {}, findings) : el('p', { textContent: '无问题。' }),
        ]));
      }
    }

    // ---- 安全要求说明 ----
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: '本页不做的事' }),
      el('ul', {}, [
        el('li', { textContent: '不提供 Docker 原始命令执行接口。' }),
        el('li', { textContent: '不展示宿主机路径、密钥或凭据内容。' }),
        el('li', { textContent: '不提供直接修改安全配置的按钮。' }),
        el('li', { textContent: '所有写操作仍走 Server API 与权限门禁。' }),
        el('li', { textContent: 'Apply Restore 不在本页提供：它必须走独立高风险流程。' }),
      ]),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Operations Center' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
