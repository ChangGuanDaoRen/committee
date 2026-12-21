// 应用状态（POC-06）。
//
// 只保存 UI 需要的只读状态；不保存任何身份凭据。

export const state = {
  mode: null,
  authenticated: false,
  persona: null,
  principalId: null,
  personas: [],
  status: null,
};

export function setStatus(s) {
  state.mode = s.mode;
  state.status = s;
  state.authenticated = Boolean(s.authenticated);
  state.personas = s.personas ?? [];
}

export function setSession(s) {
  state.authenticated = Boolean(s.authenticated);
  state.persona = s.persona ?? null;
  state.principalId = s.principalId ?? null;
}

export function isTestOnly() { return state.mode === 'test_only'; }
export function isLocked() { return state.mode === 'production_locked'; }
