// Security Center 视图（POC-08）。
//
// 只展示服务端返回的动态状态。所有数据来自 /api/v1/security/posture，
// 服务端从真实运行环境采集，前端不做任何推断。
//
// 硬约束：
//   - 不使用 innerHTML（只 textContent）
//   - 不显示密钥内容
//   - 不提供任何「修改安全状态」的入口
//   - not_verified 明确显示为「未验证」，不显示为绿色

import { el, replace, kvList, loading, errorBox, badge } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

const STATUS_LABEL = {
  ok: '通过',
  warn: '警告',
  fail: '失败',
  locked: '未启用',
  not_applicable: '不适用',
  not_verified: '未验证',
};

const STATUS_CLASS = {
  ok: 'status-ok',
  warn: 'status-warn',
  fail: 'status-fail',
  locked: 'status-locked',
  not_applicable: 'status-na',
  not_verified: 'status-unknown',
};

const CATEGORY_LABEL = {
  identity: '身份安全',
  execution: '执行隔离',
  data: '数据保护',
  backup: '备份恢复',
  governance: '治理',
  migration: '迁移',
  server: '服务端',
};

function statusBadge(status) {
  return el('span', {
    className: `status-badge ${STATUS_CLASS[status] ?? ''}`,
    textContent: STATUS_LABEL[status] ?? status,
  });
}

function checkRow(check) {
  const children = [
    el('div', { className: 'check-head' }, [
      statusBadge(check.status),
      el('code', { textContent: check.id }),
      check.blocking ? el('span', { className: 'check-blocking', textContent: '阻塞' }) : null,
    ].filter(Boolean)),
  ];
  if (check.reason) {
    children.push(el('p', { className: 'check-reason', textContent: check.reason }));
  }
  if (check.evidence) {
    const parts = Object.entries(check.evidence)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`);
    if (parts.length > 0) {
      children.push(el('p', { className: 'check-evidence', textContent: parts.join('  ') }));
    }
  }
  children.push(el('p', { className: 'check-time', textContent: `检查于 ${check.checkedAt}` }));
  return el('div', { className: 'check-item' }, children);
}

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Security Center' }), modeBanner(state.mode), loading()]);

  try {
    const status = await api.get('/api/v1/status');
    const nodes = [el('h2', { textContent: 'Security Center' }), modeBanner(state.mode)];

    let posture = null;
    let postureError = null;
    if (status.authenticated) {
      try {
        posture = await api.get('/api/v1/security/posture');
      } catch (error) {
        postureError = error.message;
      }
    }

    // ---- Root / 认证状态（无需登录也能看） ----
    let rootStatus = null;
    try {
      rootStatus = await api.get('/api/v1/security/root-status');
    } catch { /* 忽略 */ }

    if (rootStatus) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '身份安全' }),
        kvList([
          ['Root 状态', rootStatus.enrolled ? '已注册' : 'ROOT NOT ENROLLED'],
          ['Passkey 凭据数', String(rootStatus.credentialCount)],
          ['初始注册入口', rootStatus.enrollmentClosed ? '已永久关闭' : '开放（仅一次）'],
          ['注册时间', rootStatus.enrolledAt ?? '—'],
          ['认证策略版本', rootStatus.policyVersion],
        ]),
        !rootStatus.enrolled
          ? el('p', {
            className: 'hint',
            textContent: 'Root 需要你亲自完成 Passkey 注册：node scripts/root-enroll.mjs begin',
          })
          : null,
      ].filter(Boolean)));
    }

    if (!status.authenticated) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '详细安全状态' }),
        el('p', { textContent: '需要先登录才能查看完整安全状态（含各 Store 与隔离验证）。' }),
      ]));
      replace(container, nodes);
      return;
    }

    if (postureError) {
      nodes.push(errorBox(`安全状态加载失败：${postureError}`));
      replace(container, nodes);
      return;
    }

    if (!posture) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '安全状态' }),
        el('p', { textContent: '服务端未返回安全状态数据。' }),
      ]));
      replace(container, nodes);
      return;
    }

    // ---- Readiness ----
    const readinessCard = el('div', { className: 'card' }, [
      el('h3', { textContent: '安全就绪度' }),
      el('div', { className: 'readiness-row' }, [
        el('span', { className: 'readiness-level', textContent: posture.readiness.level }),
      ]),
      el('p', { textContent: posture.readiness.reasons.join('；') || '—' }),
    ]);
    const counts = posture.readiness.counts ?? {};
    readinessCard.appendChild(kvList(
      Object.entries(counts).filter(([, v]) => v > 0)
        .map(([k, v]) => [STATUS_LABEL[k] ?? k, String(v)]),
    ));
    nodes.push(readinessCard);

    // ---- 按分类展示 ----
    const byCategory = {};
    for (const check of posture.checks) {
      if (!byCategory[check.category]) byCategory[check.category] = [];
      byCategory[check.category].push(check);
    }

    for (const [category, checks] of Object.entries(byCategory)) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: CATEGORY_LABEL[category] ?? category }),
        el('div', { className: 'check-list' }, checks.map(checkRow)),
      ]));
    }

    // ---- 阻塞项 ----
    if (posture.blockingIssues && posture.blockingIssues.length > 0) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: `阻塞项（${posture.blockingIssues.length}）` }),
        el('ul', {}, posture.blockingIssues.map((b) => el('li', {
          textContent: `${b.id}：${b.reason ?? STATUS_LABEL[b.status]}`,
        }))),
      ]));
    }

    // ---- 明确说明 ----
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: '本页不做的事' }),
      el('ul', {}, [
        el('li', { textContent: '不显示任何密钥、凭据或会话内容。' }),
        el('li', { textContent: '不提供修改安全状态的入口——所有写操作仍走 API 与权限门禁。' }),
        el('li', { textContent: '「未验证」不等于「通过」：没跑过的集成测试不会显示为绿色。' }),
        el('li', { textContent: 'SQLite 数据库本身未加密（只有 Blob 加密），元数据为明文。' }),
      ]),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Security Center' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
