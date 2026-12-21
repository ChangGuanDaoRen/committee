// Authorization 视图（POC-06）。

import { el, replace, table, loading, errorBox, badge } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Authorization' }), modeBanner(state.mode), loading()]);

  try {
    const [mandates, delegations] = await Promise.all([
      api.get('/api/v1/authorization/mandates'),
      api.get('/api/v1/authorization/delegations'),
    ]);

    const nodes = [
      el('h2', { textContent: 'Authorization' }),
      modeBanner(state.mode),
      el('p', { className: 'section-note', textContent: 'Mandate 是权限的唯一来源。失效、撤销、过期的历史记录全部保留。' }),
    ];

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `Mandate（${mandates.mandates.length}）` }),
      table(
        [{ label: 'Mandate' }, { label: '被授权者' }, { label: 'Actions' }, { label: '状态' }, { label: '依据决议' }],
        mandates.mandates,
        (m) => el('tr', {}, [
          el('td', { className: 'mono', textContent: m.mandateId }),
          el('td', { className: 'mono', textContent: m.granteePrincipalId }),
          el('td', { textContent: m.actions.join(', ') }),
          el('td', {}, [badge(m.status, m.status === 'active' ? 'ok' : 'dim')]),
          el('td', { className: 'mono', textContent: m.basisDecisionId ?? '—' }),
        ]),
      ),
    ]));

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `Delegation（${delegations.delegations.length}）` }),
      table(
        [{ label: 'Delegation' }, { label: '委派人' }, { label: '被委派人' }, { label: '深度' }, { label: '状态' }],
        delegations.delegations,
        (d) => el('tr', {}, [
          el('td', { className: 'mono', textContent: d.delegationId }),
          el('td', { className: 'mono', textContent: d.delegatorPrincipalId }),
          el('td', { className: 'mono', textContent: d.delegateePrincipalId }),
          el('td', { textContent: String(d.depth) }),
          el('td', {}, [badge(d.status, d.status === 'active' ? 'ok' : 'dim')]),
        ]),
      ),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Authorization' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
