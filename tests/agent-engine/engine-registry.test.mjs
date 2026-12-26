import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngineRegistry, NATIVE_ENGINE_ID, NATIVE_ENGINE_VERSION } from '../../src/agent-engine/index.mjs';

test('ER1：注册 Committee Native Engine；非法 kind 拒绝', () => {
  const r = createEngineRegistry();
  const e = r.register({ engineId: NATIVE_ENGINE_ID, engineVersion: NATIVE_ENGINE_VERSION, engineKind: 'committee_native', supportedCapabilities: ['multi_turn_agent_loop'] });
  assert.equal(e.engineKind, 'committee_native');
  assert.equal(r.get(NATIVE_ENGINE_ID).engineVersion, '1.0.0');
  assert.throws(() => r.register({ engineId: 'x', engineKind: 'my-agent' }), /非法 engineKind/);
});

test('ER2：Readiness 由证据计算，不用配置伪造', () => {
  const r = createEngineRegistry();
  r.register({ engineId: NATIVE_ENGINE_ID, engineVersion: NATIVE_ENGINE_VERSION, engineKind: 'committee_native' });
  const none = r.readiness({});
  assert.equal(none.agent_loop_readiness, 'not_verified');
  assert.equal(none.session_persistence_readiness, 'not_verified');
  assert.equal(none.production_readiness, 'not_ready');
  const fakeStore = { checkIntegrity: () => ({ ok: true, sessionCount: 2 }), listSessions: () => [{ lastCheckpointId: 'c1' }] };
  const withEvidence = r.readiness({ sessionStore: fakeStore, runtimeEvidence: { status: 'valid', doc: { workerTokenVerified: true, jobMembershipVerified: true } } });
  assert.equal(withEvidence.agent_loop_readiness, 'execution_evidence_present');
  assert.equal(withEvidence.checkpoint_recovery_readiness, 'evidence_available');
  assert.equal(withEvidence.runtime_execution_readiness, 'verified');
});
