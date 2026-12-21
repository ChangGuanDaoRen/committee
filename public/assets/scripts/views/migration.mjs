// Migration Center 视图（POC-06）。
//
// 必须显著显示 READ ONLY · DRY RUN ONLY · NO IMPORT。

import { el, replace, table, loading, errorBox, badge, kvList } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Migration Center' }), modeBanner(state.mode), loading()]);

  try {
    const sources = await api.get('/api/v1/migration/sources');
    const centralStatus = await api.get('/api/v1/migration/status?source=central');
    const myAgentStatus = await api.get('/api/v1/migration/status?source=my-agent');

    const nodes = [
      el('h2', { textContent: 'Migration Center' }),
      modeBanner(state.mode),
      el('div', { className: 'banner locked', textContent: 'READ ONLY · DRY RUN ONLY · NO IMPORT · 本阶段不执行任何真实数据导入' }),
    ];

    // 来源
    const srcCard = el('div', { className: 'card' }, [el('h3', { textContent: '旧项目来源' })]);
    srcCard.appendChild(table(
      [{ label: '别名' }, { label: '角色' }, { label: '说明' }],
      sources.sources,
      (s) => el('tr', {}, [
        el('td', { className: 'mono', textContent: s.alias }),
        el('td', { textContent: s.role }),
        el('td', { textContent: s.description }),
      ]),
    ));
    nodes.push(srcCard);

    // 扫描状态
    for (const [label, st] of [['C:\\central', centralStatus], ['C:\\tools\\my-agent', myAgentStatus]]) {
      const card = el('div', { className: 'card' }, [
        el('h3', { textContent: label }),
        kvList([
          ['状态', st.status],
          ['是否已扫描', st.scanned ? 'yes' : 'NO'],
          ['模式', st.mode],
          ['读取内容', st.contentRead ? 'YES（不应发生）' : 'no（metadata-only）'],
          ['导入执行器', st.importExecutorAvailable ? 'available' : 'NOT IMPLEMENTED'],
        ]),
      ]);
      if (st.notes) {
        const ul = el('ul');
        for (const n of st.notes) ul.appendChild(el('li', { textContent: n }));
        card.appendChild(ul);
      }
      if (st.assetMap) {
        card.appendChild(el('h3', { textContent: '资产映射建议' }));
        card.appendChild(table(
          [{ label: '资产' }, { label: 'Committee 去向' }, { label: '处理' }],
          st.assetMap,
          (a) => el('tr', {}, [
            el('td', { textContent: a.asset }),
            el('td', { textContent: a.target ?? '—' }),
            el('td', {}, [badge(a.status, a.status === 'exclude' ? 'dim' : 'warn')]),
          ]),
        ));
      }
      nodes.push(card);
    }

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: '本阶段边界' }),
      el('ul', {}, [
        el('li', { textContent: '只提供 metadata-only 只读扫描器与 dry-run 计划。' }),
        el('li', { textContent: '不实现 Import Executor；executeImport 永远抛 MIGRATION_IMPORT_NOT_IMPLEMENTED。' }),
        el('li', { textContent: '不读取、不修改、不写入 C:\\central 与 C:\\tools\\my-agent。' }),
        el('li', { textContent: '历史决策不会被自动转成正式决议；工程笔记不会被自动转成组织档案。' }),
        el('li', { textContent: '真实路径扫描需由用户手动运行 CLI：npm run legacy:inventory -- --source central --dry-run' }),
      ]),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Migration Center' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
