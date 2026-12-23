// Knowledge Sources 视图（POC-10）。
//
// 展示：Obsidian CLI 状态、已注册来源、项目、提案、实例锁状态。
//
// 安全要求（与 POC-07 一致）：
// - 只 textContent，无 innerHTML
// - 不展示宿主机路径、凭据或公钥
// - 不提供删除/移动/任意命令入口
// - 不提供「跳过 CAS」按钮

import { el, replace, kvList, loading, errorBox, badge } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

function tone(status) {
  if (status === 'ok' || status === 'ready' || status === 'applied' || status === 'active') return 'ok';
  if (status === 'read_only_ready' || status === 'pending' || status === 'approved') return 'warn';
  if (status === 'stale' || status === 'failed' || status === 'blocked') return 'fail';
  return 'dim';
}

export async function render(container) {
  replace(container, [
    el('h2', { textContent: 'Knowledge Sources' }),
    modeBanner(state.mode),
    loading(),
  ]);

  try {
    const status = await api.get('/api/v1/status');
    const nodes = [el('h2', { textContent: 'Knowledge Sources' }), modeBanner(state.mode)];

    if (!status.authenticated) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '需要登录' }),
        el('p', { textContent: '知识来源与提案需要先登录。' }),
      ]));
      replace(container, nodes);
      return;
    }

    // 需要 committeeId：取第一个可读委员会
    let committees = [];
    try {
      committees = (await api.get('/api/v1/organization/committees')).committees ?? [];
    } catch { /* 无权限 */ }
    const committeeId = committees[0]?.committeeId;
    if (!committeeId) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '没有可读委员会' }),
        el('p', { textContent: '知识来源按委员会授权，当前没有可读的委员会。' }),
      ]));
      replace(container, nodes);
      return;
    }
    const q = `?committeeId=${encodeURIComponent(committeeId)}`;

    // ---- Obsidian CLI ----
    let obsidian = null;
    try { obsidian = await api.get(`/api/v1/knowledge/obsidian/status${q}`); } catch { /* 忽略 */ }
    if (obsidian) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: 'Obsidian 官方 CLI' }),
        kvList([
          ['CLI 可用', obsidian.cliAvailable ? 'YES' : 'NO'],
          ['CLI 已知 Vault 数', String(obsidian.vaultCount)],
          ['已注册来源数', String(obsidian.registeredSourceCount)],
        ]),
        el('p', { className: 'hint', textContent: obsidian.note ?? '' }),
      ]));
    }

    // ---- 来源 ----
    let sources = [];
    let projects = [];
    try {
      const r = await api.get(`/api/v1/knowledge/sources${q}`);
      sources = r.sources ?? [];
      projects = r.projects ?? [];
    } catch (error) {
      nodes.push(errorBox(`来源加载失败：${error.message}`));
    }

    if (sources.length > 0) {
      const rows = sources.map((s) => el('div', { className: 'check-item' }, [
        el('div', { className: 'check-head' }, [
          badge(s.accessMode, tone(s.accessMode === 'read_only' ? 'read_only_ready' : 'ok')),
          el('code', { textContent: s.sourceId }),
          el('span', { textContent: s.displayName }),
        ]),
        el('p', { className: 'check-evidence', textContent:
          `类型 ${s.sourceType} · 读 ${s.capabilities.read ? 'Y' : 'N'} · 搜 ${s.capabilities.search ? 'Y' : 'N'}`
          + ` · 建 ${s.capabilities.create ? 'Y' : 'N'} · 追加 ${s.capabilities.append ? 'Y' : 'N'}`
          + ` · 改 ${s.capabilities.update ? 'Y' : 'N'}` }),
      ]));
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: `知识来源（${sources.length}）` }),
        el('div', { className: 'check-list' }, rows),
        el('p', { className: 'hint', textContent:
          '来源只存 Committee 内部 ID 与能力声明；不展示本机路径。' }),
      ]));
    } else {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '知识来源' }),
        el('p', { textContent: '尚未注册任何来源（vault_not_registered）。' }),
      ]));
    }

    // ---- 项目 ----
    if (projects.length > 0) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: `项目（${projects.length}）` }),
        kvList(projects.map((p) => [p.projectId, p.displayName])),
      ]));
    }

    // ---- 提案 ----
    let proposals = [];
    try {
      proposals = (await api.get(`/api/v1/knowledge/proposals${q}`)).proposals ?? [];
    } catch { /* 无权限或未配置 */ }
    const pending = proposals.filter((p) => p.status === 'pending' || p.status === 'approved');
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `修改提案（待处理 ${pending.length} / 共 ${proposals.length}）` }),
      proposals.length === 0
        ? el('p', { textContent: '暂无提案。' })
        : el('div', { className: 'check-list' }, proposals.slice(0, 20).map((p) => el('div', {
          className: 'check-item',
        }, [
          el('div', { className: 'check-head' }, [
            badge(p.status, tone(p.status)),
            el('code', { textContent: p.proposalId }),
          ]),
          el('p', { className: 'check-evidence', textContent:
            `${p.sourceId} · ${p.relativePath} · ${p.contentSize} 字节` }),
          el('p', { className: 'check-time', textContent:
            `base ${String(p.baseContentHash).slice(0, 12)}… → 提案 ${String(p.proposedContentHash).slice(0, 12)}…` }),
          p.lastError ? el('p', { className: 'check-reason', textContent: p.lastError }) : null,
        ].filter(Boolean)))),
      el('p', { className: 'hint', textContent:
        '应用提案前会重新读取文档并比对 Hash；不一致则拒绝覆盖（不会静默改写用户笔记）。' }),
    ]));

    // ---- 实例锁 ----
    let instance = null;
    try { instance = await api.get('/api/v1/operations/instance'); } catch { /* 忽略 */ }
    if (instance) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '本机实例锁' }),
        kvList([
          ['锁启用', instance.enabled ? 'YES' : 'NO'],
          ['Instance ID', instance.instanceId ?? '—'],
          ['状态', instance.lock.state],
          ['PID', instance.lock.pid === null ? '—' : String(instance.lock.pid)],
          ['PID 存活', instance.lock.pidAlive === null ? '—' : (instance.lock.pidAlive ? 'YES' : 'NO')],
          ['PID 复用风险', instance.lock.pidReuseRisk ? 'YES' : 'NO'],
          ['需人工恢复', instance.lock.needsManualRecovery ? 'YES' : 'NO'],
          ['Lease', instance.lock.leaseMs ? `${instance.lock.leaseMs} ms` : '—'],
        ]),
        instance.lock.reason ? el('p', { className: 'hint', textContent: instance.lock.reason }) : null,
      ].filter(Boolean)));
    }

    // ---- 就绪度 ----
    let readiness = null;
    try { readiness = await api.get('/api/v1/readiness'); } catch { /* 忽略 */ }
    if (readiness) {
      const dims = Object.entries(readiness.dimensions ?? {}).map(([k, v]) => el('div', {
        className: 'check-item',
      }, [
        el('div', { className: 'check-head' }, [
          badge(v.status, tone(v.status)),
          el('code', { textContent: k }),
        ]),
        el('p', { className: 'check-reason', textContent: v.note ?? '' }),
      ]));
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '就绪度维度（真实探测）' }),
        el('div', { className: 'check-list' }, dims),
        el('p', { className: 'hint', textContent:
          'production_readiness 只有在所有其他维度都就绪时才可能为 ok。' }),
      ]));
    }

    // ---- 能力说明 ----
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: '本页不做的事' }),
      el('ul', {}, [
        el('li', { textContent: 'Vault 读写只经 Obsidian 官方 CLI；本系统不直接读写 Vault 文件。' }),
        el('li', { textContent: '不提供删除、移动、重命名、历史恢复、插件或主题操作。' }),
        el('li', { textContent: '不展示宿主机绝对路径、密钥或凭据。' }),
        el('li', { textContent: '不允许跳过 Hash 校验应用提案。' }),
        el('li', { textContent: '不自动注册 Vault、不扫描磁盘、不猜主 Vault。' }),
      ]),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Knowledge Sources' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
