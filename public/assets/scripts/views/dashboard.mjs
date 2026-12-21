// Dashboard 视图（POC-06）。

import { el, replace, kvList, badge, loading, errorBox } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Dashboard' }), modeBanner(state.mode), loading()]);

  try {
    const data = await api.get('/api/v1/dashboard');
    const nodes = [
      el('h2', { textContent: 'Dashboard' }),
      modeBanner(state.mode),
    ];

    // 统计卡片
    const stats = el('div', { className: 'grid cols-4' });
    const items = [
      ['委员会', data.counts.committees],
      ['主体', data.counts.principals],
      ['有效成员', data.counts.activeMemberships],
      ['有效 Mandate', data.counts.activeMandates],
      ['会议', data.counts.meetings],
      ['进行中会议', data.counts.openMeetings],
      ['提案', data.counts.proposals],
      ['待处理提案', data.counts.pendingProposals],
      ['决议', data.counts.decisions],
      ['已通过决议', data.counts.adoptedDecisions],
      ['知识项', data.counts.knowledgeItems],
    ];
    for (const [label, value] of items) {
      stats.appendChild(el('div', { className: 'stat' }, [
        el('div', { className: 'label', textContent: label }),
        el('div', { className: 'value', textContent: String(value) }),
      ]));
    }
    nodes.push(stats);

    // 完整性
    const integrityCard = el('div', { className: 'card' }, [
      el('h3', { textContent: '完整性' }),
      kvList([
        ['Org Store', data.integrity.ok ? 'ok' : 'FAILED'],
        ['不变量', data.integrity.invariants ? 'ok' : 'FAILED'],
        ['投影一致', data.integrity.projection ? 'ok' : 'FAILED'],
      ]),
    ]);
    nodes.push(integrityCard);

    // Adapter
    if (data.adapters.length > 0) {
      const adapterCard = el('div', { className: 'card' }, [
        el('h3', { textContent: 'Runtime Adapter' }),
      ]);
      const ul = el('ul');
      for (const a of data.adapters) {
        ul.appendChild(el('li', {}, [
          el('span', { textContent: `${a.adapterId} ` }),
          badge(a.enabled ? 'enabled' : 'disabled', a.enabled ? 'ok' : 'dim'),
          a.testOnly ? badge('TEST ONLY', 'test-only') : null,
        ]));
      }
      adapterCard.appendChild(ul);
      nodes.push(adapterCard);
    }

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Dashboard' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
