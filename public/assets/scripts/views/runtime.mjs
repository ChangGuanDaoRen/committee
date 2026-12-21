// Runtime & Execution 视图（POC-06）。

import { el, replace, table, loading, errorBox, badge } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Runtime & Execution' }), modeBanner(state.mode), loading()]);

  try {
    const [runs, invocations] = await Promise.all([
      api.get('/api/v1/runtime/runs'),
      api.get('/api/v1/audit/tool-invocations'),
    ]);

    const nodes = [
      el('h2', { textContent: 'Runtime & Execution' }),
      modeBanner(state.mode),
      el('p', { className: 'section-note', textContent: '不展示模型思维链、API Key、Cookie、私钥、环境变量。只展示你自己的 Run 与工具调用。' }),
    ];

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `Run（${runs.runs.length}）` }),
      table(
        [{ label: 'Run' }, { label: 'Adapter' }, { label: '状态' }, { label: '创建时间' }],
        runs.runs,
        (r) => el('tr', {}, [
          el('td', { className: 'mono', textContent: r.runId }),
          el('td', { textContent: r.adapterId }),
          el('td', {}, [badge(r.status, r.status === 'completed' ? 'ok'
            : r.status === 'outcome_unknown' ? 'warn'
            : r.status === 'failed' ? 'danger' : 'dim')]),
          el('td', { textContent: r.createdAt ?? '—' }),
        ]),
      ),
    ]));

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `Tool Invocation（${invocations.invocations.length}）` }),
      table(
        [{ label: 'Invocation' }, { label: '工具' }, { label: '状态' }],
        invocations.invocations,
        (i) => el('tr', {}, [
          el('td', { className: 'mono', textContent: i.invocationId }),
          el('td', { textContent: i.toolId }),
          el('td', {}, [badge(i.status, i.status === 'succeeded' ? 'ok'
            : i.status === 'failed' ? 'danger' : 'dim')]),
        ]),
      ),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Runtime & Execution' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
