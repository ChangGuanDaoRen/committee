// 前端路由（POC-06）。
//
// 基于 hash 路由，支持浏览器前进/后退。

export const ROUTES = Object.freeze([
  { path: '/dashboard', label: 'Dashboard', view: 'dashboard' },
  { path: '/organization', label: 'Organization', view: 'organization' },
  { path: '/authorization', label: 'Authorization', view: 'authorization' },
  { path: '/governance', label: 'Governance', view: 'governance' },
  { path: '/runtime', label: 'Runtime & Execution', view: 'runtime' },
  { path: '/knowledge', label: 'Knowledge & Archive', view: 'knowledge' },
  { path: '/knowledge-sources', label: 'Knowledge Sources', view: 'knowledge-sources' },
  { path: '/work', label: 'Knowledge Work', view: 'work' },
  { path: '/migration', label: 'Migration Center', view: 'migration' },
  { path: '/security', label: 'Security Center', view: 'security' },
  { path: '/operations', label: 'Operations Center', view: 'operations' },
  { path: '/system', label: 'System & Integrity', view: 'system' },
]);

export function currentPath() {
  const hash = window.location.hash.replace(/^#/, '');
  return hash === '' ? '/dashboard' : hash;
}

export function navigate(path) {
  window.location.hash = path;
}

export function onRouteChange(handler) {
  window.addEventListener('hashchange', () => handler(currentPath()));
}
