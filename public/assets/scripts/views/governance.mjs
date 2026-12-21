// Governance 视图（POC-06）。

import { el, replace, table, loading, errorBox, badge } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Governance' }), modeBanner(state.mode), loading()]);

  try {
    const [meetings, proposals, votes, decisions, minutes] = await Promise.all([
      api.get('/api/v1/governance/meetings'),
      api.get('/api/v1/governance/proposals'),
      api.get('/api/v1/governance/votes'),
      api.get('/api/v1/governance/decisions'),
      api.get('/api/v1/governance/minutes'),
    ]);

    const nodes = [
      el('h2', { textContent: 'Governance' }),
      modeBanner(state.mode),
      el('p', { className: 'section-note' }, [
        el('span', { textContent: '治理规则状态：' }),
        badge('CANDIDATE · TEST ONLY', 'test-only'),
        el('span', { textContent: ' 候选规则未激活为正式制度；票数由服务端从 VoteCast 事件重算。' }),
      ]),
    ];

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `会议（${meetings.meetings.length}）` }),
      table(
        [{ label: 'Meeting' }, { label: '标题' }, { label: '状态' }, { label: '规则' }],
        meetings.meetings,
        (m) => el('tr', {}, [
          el('td', { className: 'mono', textContent: m.meetingId }),
          el('td', { textContent: m.title }),
          el('td', {}, [badge(m.status, m.status === 'open' ? 'ok' : 'dim')]),
          el('td', { className: 'mono', textContent: `${m.ruleSetId}@${m.ruleSetVersion}` }),
        ]),
      ),
    ]));

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `提案（${proposals.proposals.length}）` }),
      table(
        [{ label: 'Proposal' }, { label: '标题' }, { label: 'Revision' }, { label: '状态' }],
        proposals.proposals,
        (p) => el('tr', {}, [
          el('td', { className: 'mono', textContent: p.proposalId }),
          el('td', { textContent: p.title }),
          el('td', { textContent: `v${p.revision}` }),
          el('td', {}, [badge(p.status, p.status === 'decided' ? 'ok' : 'dim')]),
        ]),
      ),
    ]));

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `表决（${votes.votes.length}）` }),
      table(
        [{ label: 'Vote' }, { label: '状态' }, { label: '结果' }, { label: 'for/against/abstain' }, { label: '法定人数' }],
        votes.votes,
        (v) => el('tr', {}, [
          el('td', { className: 'mono', textContent: v.voteId }),
          el('td', {}, [badge(v.status, v.status === 'closed' ? 'dim' : 'warn')]),
          el('td', {}, [v.outcome ? badge(v.outcome, v.outcome === 'adopted' ? 'ok' : 'danger') : el('span', { textContent: '—' })]),
          el('td', { textContent: v.forCount === null ? '—' : `${v.forCount}/${v.againstCount}/${v.abstainCount}` }),
          el('td', { textContent: String(v.quorumRequired) }),
        ]),
      ),
    ]));

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `决议（${decisions.decisions.length}）` }),
      table(
        [{ label: 'Decision' }, { label: 'Proposal' }, { label: '结果' }],
        decisions.decisions,
        (d) => el('tr', {}, [
          el('td', { className: 'mono', textContent: d.decisionId }),
          el('td', { className: 'mono', textContent: d.proposalId }),
          el('td', {}, [badge(d.outcome, d.outcome === 'adopted' ? 'ok' : 'danger')]),
        ]),
      ),
    ]));

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `纪要（${minutes.minutes.length}）` }),
      table(
        [{ label: 'Minutes' }, { label: '版本' }, { label: '状态' }, { label: '内容 Hash' }],
        minutes.minutes,
        (m) => el('tr', {}, [
          el('td', { className: 'mono', textContent: m.minutesId }),
          el('td', { textContent: `v${m.version}` }),
          el('td', {}, [badge(m.status, m.status === 'approved' ? 'ok' : 'dim')]),
          el('td', { className: 'mono', textContent: `${m.contentHash.slice(0, 16)}…` }),
        ]),
      ),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Governance' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
