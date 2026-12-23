// 应用入口（POC-06）。
//
// 只用 textContent 构造 DOM；不加载任何第三方资源。

import { el, replace, clear } from './components/dom.mjs';
import { setStatus, setSession, state } from './state.mjs';
import { api, setCsrfToken } from './api-client.mjs';
import { ROUTES, currentPath, navigate, onRouteChange } from './router.mjs';

const VIEW_MODULES = {
  dashboard: () => import('./views/dashboard.mjs'),
  organization: () => import('./views/organization.mjs'),
  authorization: () => import('./views/authorization.mjs'),
  governance: () => import('./views/governance.mjs'),
  runtime: () => import('./views/runtime.mjs'),
  knowledge: () => import('./views/knowledge.mjs'),
  'knowledge-sources': () => import('./views/knowledge-sources.mjs'),
  work: () => import('./views/work.mjs'),
  migration: () => import('./views/migration.mjs'),
  system: () => import('./views/system.mjs'),
};

function buildSidebar() {
  const nav = el('nav');
  for (const route of ROUTES) {
    const a = el('a', { href: `#${route.path}`, textContent: route.label });
    if (currentPath() === route.path) a.setAttribute('aria-current', 'page');
    nav.appendChild(a);
  }
  return nav;
}

function buildTopbar() {
  const bar = el('div', { className: 'topbar' });
  bar.appendChild(el('span', { textContent: 'Committee' }));
  bar.appendChild(el('span', { className: 'spacer' }));

  if (state.mode === 'test_only') {
    bar.appendChild(el('span', { className: 'badge test-only', textContent: 'TEST ONLY' }));
  } else if (state.mode === 'production_locked') {
    bar.appendChild(el('span', { className: 'badge locked', textContent: 'PRODUCTION LOCKED' }));
  }

  if (state.authenticated) {
    bar.appendChild(el('span', { textContent: `身份：${state.persona ?? state.principalId}` }));
    const logout = el('button', { textContent: '登出' });
    logout.addEventListener('click', async () => {
      try { await api.del('/api/v1/session'); } catch { /* 忽略 */ }
      setCsrfToken(null);
      setSession({ authenticated: false });
      window.location.reload();
    });
    bar.appendChild(logout);
  }
  return bar;
}

function buildLoginPanel() {
  const panel = el('div', { className: 'card' });
  panel.appendChild(el('h3', { textContent: '选择 Demo 身份（TEST ONLY · SYNTHETIC IDENTITY）' }));

  if (state.personas.length === 0) {
    panel.appendChild(el('p', { className: 'section-note', textContent: '当前模式没有可用的 Demo 身份。生产模式需要真实认证方案，尚未配置。' }));
    return panel;
  }

  for (const p of state.personas) {
    const btn = el('button', { className: 'primary', textContent: `以 ${p.alias} 登录` });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await api.post('/api/v1/session', { persona: p.alias });
        setCsrfToken(res.csrfToken);
        setSession({ authenticated: true, persona: res.persona, principalId: res.principalId });
        window.location.reload();
      } catch (error) {
        btn.disabled = false;
        panel.appendChild(el('div', { className: 'error-box', textContent: `登录失败：${error.message}` }));
      }
    });
    panel.appendChild(el('div', { className: 'form-actions' }, [btn]));
  }
  return panel;
}

async function renderRoute(container) {
  const path = currentPath();
  const route = ROUTES.find((r) => r.path === path);
  if (!route) {
    replace(container, [el('h2', { textContent: '页面不存在' })]);
    return;
  }

  // 未登录时只显示登录面板（System 页面例外，可以看版本信息）
  if (!state.authenticated && route.view !== 'system') {
    replace(container, [
      el('h2', { textContent: route.label }),
      el('div', { className: 'section-note', textContent: '需要登录后才能查看组织数据。' }),
      buildLoginPanel(),
    ]);
    return;
  }

  const loader = VIEW_MODULES[route.view];
  if (!loader) {
    replace(container, [el('h2', { textContent: '视图未实现' })]);
    return;
  }
  const mod = await loader();
  await mod.render(container);
}

async function bootstrap() {
  const sidebar = document.getElementById('sidebar');
  const topbar = document.getElementById('topbar');
  const main = document.getElementById('main');

  // 初始状态
  try {
    const status = await api.get('/api/v1/status');
    setStatus(status);
  } catch (error) {
    replace(main, [el('div', { className: 'error-box', textContent: `无法连接服务：${error.message}` })]);
    return;
  }

  // 取 Session
  try {
    const session = await api.get('/api/v1/session');
    if (session.authenticated) {
      setCsrfToken(session.csrfToken);
      setSession({ authenticated: true, persona: session.persona, principalId: session.principalId });
    } else {
      setSession({ authenticated: false });
    }
  } catch { setSession({ authenticated: false }); }

  clear(sidebar);
  sidebar.appendChild(el('h1', { textContent: 'Committee' }));
  sidebar.appendChild(buildSidebar());

  clear(topbar);
  for (const child of Array.from(buildTopbar().childNodes)) topbar.appendChild(child);

  await renderRoute(main);
  onRouteChange(async () => {
    // 路由切换时更新导航高亮
    clear(sidebar);
    sidebar.appendChild(el('h1', { textContent: 'Committee' }));
    sidebar.appendChild(buildSidebar());
    await renderRoute(main);
  });
}

bootstrap();
