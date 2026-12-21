// 模式横幅（POC-06）。
//
// 必须在所有页面顶部明确显示当前模式，避免误认。

import { el } from './dom.mjs';

export function modeBanner(mode) {
  if (mode === 'test_only') {
    return el('div', {
      className: 'banner test-only',
      textContent: 'TEST ONLY · SYNTHETIC DATA · 所有数据均为合成演示数据，不是真实组织',
    });
  }
  if (mode === 'production_locked') {
    return el('div', {
      className: 'banner locked',
      textContent: 'PRODUCTION LOCKED · 未配置真实认证与 Root 方案，所有写操作与组织管理不可用',
    });
  }
  return el('div', {
    className: 'banner locked',
    textContent: 'UNKNOWN MODE · 未识别的运行模式',
  });
}
