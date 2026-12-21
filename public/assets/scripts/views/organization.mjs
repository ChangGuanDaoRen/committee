// Organization 视图（POC-06）。

import { el, replace, table, loading, errorBox, badge, kvList } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Organization' }), modeBanner(state.mode), loading()]);

  try {
    const [committees, principals, memberships, roles] = await Promise.all([
      api.get('/api/v1/organization/committees'),
      api.get('/api/v1/organization/principals'),
      api.get('/api/v1/organization/memberships'),
      api.get('/api/v1/organization/roles'),
    ]);

    const nodes = [
      el('h2', { textContent: 'Organization' }),
      modeBanner(state.mode),
      el('p', { className: 'section-note', textContent: 'Role = 任命事实；Mandate = 权限来源。职务名称不自动授予任何权限。' }),
    ];

    // Committee 树
    const treeCard = el('div', { className: 'card' }, [el('h3', { textContent: '委员会' })]);
    const byParent = new Map();
    for (const c of committees.committees) {
      const key = c.parentId ?? '__root__';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(c);
    }
    function buildTree(parentId) {
      const children = byParent.get(parentId) ?? [];
      if (children.length === 0) return null;
      const ul = el('ul');
      for (const c of children) {
        const li = el('li', {}, [
          el('span', { textContent: c.name }),
          el('span', { className: 'mono', textContent: ` ${c.committeeId}` }),
          c.status !== 'active' ? badge(c.status, 'dim') : null,
        ]);
        const sub = buildTree(c.committeeId);
        if (sub) li.appendChild(sub);
        ul.appendChild(li);
      }
      return ul;
    }
    const tree = el('div', { className: 'tree' });
    const rootTree = buildTree('__root__') ?? buildTree(null);
    if (rootTree) tree.appendChild(rootTree);
    else tree.appendChild(el('div', { className: 'empty', textContent: '暂无委员会' }));
    treeCard.appendChild(tree);
    nodes.push(treeCard);

    // Principal
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `主体（${principals.principals.length}）` }),
      table(
        [{ label: 'Principal ID' }, { label: '类型' }, { label: '名称' }],
        principals.principals,
        (p) => el('tr', {}, [
          el('td', { className: 'mono', textContent: p.principalId }),
          el('td', { textContent: p.kind }),
          el('td', { textContent: p.displayName }),
        ]),
      ),
    ]));

    // Membership
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `成员关系（${memberships.memberships.length}）` }),
      table(
        [{ label: 'Membership' }, { label: 'Principal' }, { label: '状态' }],
        memberships.memberships,
        (m) => el('tr', {}, [
          el('td', { className: 'mono', textContent: m.membershipId }),
          el('td', { className: 'mono', textContent: m.principalId }),
          el('td', {}, [badge(m.status, m.status === 'active' ? 'ok' : 'dim')]),
        ]),
      ),
    ]));

    // Role
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `职务定义（${roles.roleDefinitions.length}）` }),
      table(
        [{ label: 'Role Definition' }, { label: '名称' }, { label: 'Scope' }],
        roles.roleDefinitions,
        (r) => el('tr', {}, [
          el('td', { className: 'mono', textContent: r.roleDefinitionId }),
          el('td', { textContent: r.name }),
          el('td', { textContent: r.scope }),
        ]),
      ),
    ]));

    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `职务任命（${roles.roleAssignments.length}）` }),
      table(
        [{ label: 'Assignment' }, { label: 'Membership' }, { label: '状态' }],
        roles.roleAssignments,
        (a) => el('tr', {}, [
          el('td', { className: 'mono', textContent: a.roleAssignmentId }),
          el('td', { className: 'mono', textContent: a.membershipId }),
          el('td', {}, [badge(a.status, a.status === 'active' ? 'ok' : 'dim')]),
        ]),
      ),
    ]));

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Organization' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
