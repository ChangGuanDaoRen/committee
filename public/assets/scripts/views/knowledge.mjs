// Knowledge & Archive 视图（POC-06）。

import { el, replace, table, loading, errorBox, badge, kvList } from '../components/dom.mjs';
import { modeBanner } from '../components/mode-banner.mjs';
import { api } from '../api-client.mjs';
import { state } from '../state.mjs';

export async function render(container) {
  replace(container, [el('h2', { textContent: 'Knowledge & Archive' }), modeBanner(state.mode), loading()]);

  try {
    const [spaces, items] = await Promise.all([
      api.get('/api/v1/knowledge/spaces'),
      api.get('/api/v1/knowledge/items'),
    ]);

    const nodes = [
      el('h2', { textContent: 'Knowledge & Archive' }),
      modeBanner(state.mode),
      el('p', { className: 'section-note', textContent: '六类知识空间；访问需同时满足 Mandate 与对象归属。搜索只返回有权查看的项。' }),
    ];

    // 空间
    const spaceCard = el('div', { className: 'card' }, [el('h3', { textContent: '知识空间' })]);
    const ul = el('ul');
    for (const s of spaces.spaces) {
      ul.appendChild(el('li', {}, [
        el('span', { textContent: `${s.label} ` }),
        el('span', { className: 'mono', textContent: s.kind }),
        s.ownerOnly ? badge('owner-only', 'dim') : null,
        s.roleBound ? badge('role-bound', 'dim') : null,
        s.referenceOnly ? badge('reference-only', 'dim') : null,
      ]));
    }
    spaceCard.appendChild(ul);
    nodes.push(spaceCard);

    // 列表
    nodes.push(el('div', { className: 'card' }, [
      el('h3', { textContent: `可见知识项（${items.returned}）` }),
      table(
        [{ label: 'Item' }, { label: '类型' }, { label: '标题' }, { label: '分类' }, { label: '版本' }],
        items.results,
        (i) => el('tr', {}, [
          el('td', { className: 'mono', textContent: i.itemId }),
          el('td', { className: 'mono', textContent: i.kind }),
          el('td', { textContent: i.title }),
          el('td', {}, [badge(i.classification, i.classification === 'confidential' ? 'warn' : 'dim')]),
          el('td', { textContent: `v${i.currentVersion}` }),
        ]),
      ),
    ]));

    // 创建表单（仅 test_only 显示）
    if (state.mode === 'test_only') {
      const form = el('form', { className: 'card' });
      form.appendChild(el('h3', { textContent: '创建知识项（TEST ONLY）' }));

      const kindSelect = el('select', { name: 'kind' });
      for (const s of spaces.spaces) {
        kindSelect.appendChild(el('option', { value: s.kind, textContent: `${s.label}（${s.kind}）` }));
      }
      const titleInput = el('input', { name: 'title', placeholder: '标题' });
      const contentInput = el('textarea', { name: 'content', placeholder: '内容' });
      const ownerInput = el('input', { name: 'ownerPrincipalId', placeholder: 'owner principalId（owner-only 空间必填）' });
      const committeeInput = el('input', { name: 'committeeId', placeholder: 'committeeId（委员会空间必填）' });
      const roleInput = el('input', { name: 'roleDefinitionId', placeholder: 'roleDefinitionId（role_memory 必填）' });

      for (const [label, input] of [
        ['类型', kindSelect], ['标题', titleInput], ['内容', contentInput],
        ['ownerPrincipalId', ownerInput], ['committeeId', committeeInput],
        ['roleDefinitionId', roleInput],
      ]) {
        form.appendChild(el('div', { className: 'form-row' }, [
          el('label', { textContent: label }), input,
        ]));
      }

      const submit = el('button', { type: 'submit', className: 'primary', textContent: '创建' });
      const feedback = el('div', { className: 'section-note' });
      form.appendChild(el('div', { className: 'form-actions' }, [submit]));
      form.appendChild(feedback);

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        submit.disabled = true;
        feedback.textContent = '';
        try {
          const body = {
            kind: kindSelect.value,
            title: titleInput.value,
            content: contentInput.value,
            ownerPrincipalId: ownerInput.value || null,
            committeeId: committeeInput.value || null,
            roleDefinitionId: roleInput.value || null,
          };
          const created = await api.post('/api/v1/knowledge/items', body);
          feedback.textContent = `已创建：${created.itemId}`;
          setTimeout(() => render(container), 600);
        } catch (error) {
          feedback.textContent = `创建失败：${error.message}（${error.code}）`;
          submit.disabled = false;
        }
      });
      nodes.push(form);
    }

    replace(container, nodes);
  } catch (error) {
    replace(container, [
      el('h2', { textContent: 'Knowledge & Archive' }),
      modeBanner(state.mode),
      errorBox(`加载失败：${error.message}`),
    ]);
  }
}
