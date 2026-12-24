// Knowledge Work 视图（POC-11）。
//
// 展示：WorkPackage 列表/详情、Knowledge Graph 概览、CLI 调度指标、
// Windows 原生沙箱状态、实例锁。
// 只用 textContent；不展示路径、正文、凭据。

import { el, replace, kvList, loading, errorBox, badge } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Knowledge Work' }), modeBanner(state.mode), loading()]);

  try {
    const status = await api.get('/api/v1/status');
    const nodes = [el('h2', { textContent: 'Knowledge Work' }), modeBanner(state.mode)];

    if (!status.authenticated) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '需要登录' }),
        el('p', { textContent: '工作包与图谱需要先登录。' }),
      ]));
      replace(container, nodes);
      return;
    }

    const committees = await api.get('/api/v1/organization/committees').then((r) => r.committees ?? []).catch(() => []);
    const committeeId = committees[0]?.committeeId;
    if (!committeeId) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '没有可读委员会' }),
      ]));
      replace(container, nodes);
      return;
    }
    const q = `?committeeId=${encodeURIComponent(committeeId)}`;

    // ---- WorkPackage ----
    let works = [];
    try {
      works = (await api.get(`/api/v1/knowledge/work${q}`)).workPackages ?? [];
    } catch (error) { nodes.push(errorBox(`工作包加载失败：${error.message}`)); }

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `Work Packages（${works.length}）` }),
      works.length === 0
        ? el('p', { textContent: '暂无工作包。' })
        : el('div', { className: 'check-list' }, works.slice(0, 30).map((w) => el('div', {
          className: 'check-item',
        }, [
          el('div', { className: 'check-head' }, [
            badge(w.status, w.status === 'completed' ? 'ok' : 'warn'),
            el('code', { textContent: w.workId }),
            el('span', { textContent: w.title }),
          ]),
          el('p', { className: 'check-evidence', textContent:
            `project=${w.projectId} · sources=${(w.allowedSourceIds ?? []).join(',') || '—'} · manifest=${w.contextManifestId ? '有' : '无'}` }),
        ]))),
    ]));

    // ---- 跨 Store 对账 ----
    let reconcile = null;
    try { reconcile = await api.get(`/api/v1/knowledge/work/reconcile${q}`); } catch { /* 忽略 */ }
    if (reconcile) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '跨 Store 对账（只读）' }),
        kvList([
          ['工单数', String(reconcile.workCount ?? 0)],
          ['发现项', String(reconcile.findingCount ?? 0)],
          ['错误', String(reconcile.errorCount ?? 0)],
          ['需人工复核', String(reconcile.requiresManualReview ?? 0)],
          ['检查覆盖', `${reconcile.coverage?.overall ?? 'unknown'}${reconcile.verificationUnavailable ? '（有未检查项）' : ''}`],
          ['结论', reconcile.ok ? '一致（全部检查已执行）' : (reconcile.verificationUnavailable ? '无法确认：检查不完整' : '存在不一致')],
        ]),
        reconcile.coverage?.checks
          ? el('div', { className: 'check-list' }, Object.entries(reconcile.coverage.checks).map(([name, entry]) => el('div', {
            className: 'check-item',
          }, [
            el('div', { className: 'check-head' }, [
              badge(entry.status, entry.status === 'performed' ? 'ok' : (entry.status === 'not_applicable' ? 'dim' : 'warn')),
              el('code', { textContent: name }),
            ]),
            entry.reason ? el('p', { className: 'check-reason', textContent: entry.reason }) : null,
          ].filter(Boolean))))
          : null,
        (reconcile.findings ?? []).length === 0
          ? el('p', { textContent: '未发现不一致。' })
          : el('div', { className: 'check-list' }, (reconcile.findings ?? []).slice(0, 20).map((f) => el('div', {
            className: 'check-item',
          }, [
            el('div', { className: 'check-head' }, [
              badge(f.severity, f.severity === 'error' ? 'fail' : (f.severity === 'warn' ? 'warn' : 'dim')),
              el('code', { textContent: f.code }),
            ]),
            el('p', { className: 'check-reason', textContent: f.message }),
          ]))),
        el('p', { className: 'hint', textContent: '对账只报告并给出建议，不自动改工单状态；推进需显式调用 submitForReview。' }),
      ]));
    }

    // ---- Graph ----
    let overview = null;
    try { overview = await api.get(`/api/v1/knowledge/graph/overview${q}`); } catch { /* 无来源/无权限 */ }
    if (overview) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: 'Knowledge Graph（当前可见子图）' }),
        kvList([
          ['节点', String(overview.nodeCount)],
          ['边', String(overview.edgeCount)],
          ['已解析边', String(overview.resolvedEdgeCount)],
          ['未解析边', String(overview.unresolvedEdgeCount)],
          ['歧义边', String(overview.ambiguousEdgeCount)],
          ['孤立节点', String(overview.orphanCount)],
          ['来源数', String(overview.sourceCount)],
          ['项目数', String(overview.projectCount)],
          ['完整性', overview.completeness?.complete === false
            ? `partial（截断来源 ${overview.completeness.truncatedSources?.length ?? 0}、失败来源 ${overview.completeness.failedSources?.length ?? 0}、失败文档 ${overview.completeness.failedDocuments ?? 0}）`
            : 'complete'],
        ]),
        el('p', { className: 'hint', textContent: '只统计当前主体可见的来源；不返回无权文档数量。' }),
      ]));
    }

    // ---- CLI metrics ----
    let metrics = null;
    try { metrics = await api.get(`/api/v1/knowledge/metrics${q}`); } catch { /* 忽略 */ }
    if (metrics) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: 'Obsidian CLI 调度指标' }),
        kvList([
          ['请求数', String(metrics.requested ?? 0)],
          ['已执行', String(metrics.executed ?? 0)],
          ['成功 / 失败', `${metrics.succeeded ?? 0} / ${metrics.failed ?? 0}`],
          ['超时', String(metrics.timedOut ?? 0)],
          ['缓存命中', String(metrics.cacheHits ?? 0)],
          ['请求合并', String(metrics.coalesced ?? 0)],
          ['平均耗时', `${metrics.avgMs ?? 0} ms`],
          ['P95 耗时', `${metrics.p95Ms ?? 0} ms`],
        ]),
        el('p', { className: 'hint', textContent: '指标不含正文与路径。' }),
      ]));
    }

    // ---- Windows sandbox ----
    let sbx = null;
    try { sbx = await api.get('/api/v1/operations/sandbox/windows'); } catch { /* 忽略 */ }
    if (sbx) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: 'Windows 原生执行隔离' }),
        kvList([
          ['平台', sbx.platform ?? '—'],
          ['构建号', sbx.build ?? '—'],
          ['Readiness', sbx.readiness ?? '—'],
          ['网关', sbx.gateway ?? '—'],
          ['工具链', sbx.toolchain?.available ? `${sbx.toolchain.name} (${sbx.toolchain.target})` : '不可用'],
          ['PoC 源码', sbx.pocSourcePresent ? '存在' : '缺失'],
          ['未验证判据数', String((sbx.unverifiedCriteria ?? []).length)],
        ]),
        el('p', { className: 'hint', textContent: sbx.note ?? '' }),
        el('p', { className: 'hint', textContent: '未达到 verified 之前不开放真实 Shell / MCP / 网络工具。' }),
      ]));
    }

    // ---- Instance lock ----
    let inst = null;
    try { inst = await api.get('/api/v1/operations/instance'); } catch { /* 忽略 */ }
    if (inst) {
      nodes.push(el('div', { className: 'card' }, [
        el('h3', { textContent: '单实例数据目录锁' }),
        kvList([
          ['启用', inst.enabled ? 'YES' : 'NO'],
          ['状态', inst.lock?.state ?? '—'],
          ['Instance ID', inst.instanceId ?? '—'],
          ['需人工恢复', inst.lock?.needsManualRecovery ? 'YES' : 'NO'],
        ]),
      ]));
    }

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Knowledge Work' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
