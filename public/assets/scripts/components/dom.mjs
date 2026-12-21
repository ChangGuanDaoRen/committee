// 安全 DOM 构造（POC-06）。
//
// **只用 textContent，绝不用 innerHTML 插入用户内容。**
// 这是 XSS 防护的核心：所有用户提供的内容（标题、提案、纪要、知识）
// 都通过文本节点插入。

/**
 * 创建元素。
 *
 * @param {string} tag
 * @param {object} [attrs] 属性；className / id / dataset / aria-*
 * @param {Array|string|Node} [children]
 */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue;
    if (key === 'className') node.className = value;
    else if (key === 'textContent') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else node.setAttribute(key, String(value));
  }
  const kids = Array.isArray(children) ? children : [children];
  for (const child of kids) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      // 文本节点：天然安全
      node.appendChild(document.createTextNode(String(child)));
    } else if (child instanceof Node) {
      node.appendChild(child);
    }
  }
  return node;
}

/** 清空容器。 */
export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** 用新内容替换容器内容。 */
export function replace(node, children) {
  clear(node);
  const kids = Array.isArray(children) ? children : [children];
  for (const child of kids) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else if (child instanceof Node) {
      node.appendChild(child);
    }
  }
  return node;
}

/** 徽章。 */
export function badge(text, kind = 'dim') {
  return el('span', { className: `badge ${kind}`, textContent: text });
}

/** 键值列表。 */
export function kvList(pairs) {
  const dl = el('dl', { className: 'kv-list' });
  for (const [k, v] of pairs) {
    if (v === null || v === undefined) continue;
    dl.appendChild(el('dt', { textContent: k }));
    dl.appendChild(el('dd', { textContent: String(v) }));
  }
  return dl;
}

/** 表格。 */
export function table(columns, rows, renderRow) {
  const t = el('table');
  const thead = el('thead');
  const tr = el('tr');
  for (const col of columns) tr.appendChild(el('th', { textContent: col.label }));
  thead.appendChild(tr);
  t.appendChild(thead);
  const tbody = el('tbody');
  if (rows.length === 0) {
    const emptyRow = el('tr');
    emptyRow.appendChild(el('td', { colSpan: columns.length, className: 'empty', textContent: '暂无数据' }));
    tbody.appendChild(emptyRow);
  } else {
    for (const row of rows) {
      tbody.appendChild(renderRow(row));
    }
  }
  t.appendChild(tbody);
  return t;
}

/** 空状态。 */
export function empty(text = '暂无数据') {
  return el('div', { className: 'empty', textContent: text });
}

/** 错误框。 */
export function errorBox(message) {
  return el('div', { className: 'error-box', textContent: message });
}

/** 加载中。 */
export function loading(text = '加载中…') {
  return el('div', { className: 'loading', textContent: text });
}
