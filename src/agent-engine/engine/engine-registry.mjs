// Committee Agent Engine Registry（POC-12.3）。
// 只注册 Committee 自有引擎；Fixture 只能显式标记 test_fixture。
import { NATIVE_ENGINE_ID, NATIVE_ENGINE_VERSION } from './agent-engine.mjs';
import { ENGINE_PROTOCOL_VERSION } from '../contracts/engine-contracts.mjs';

const ENGINES = new Map();

export function createEngineRegistry({ entries = [] } = {}) {
  for (const entry of entries) registerEngine(entry);
  return Object.freeze({
    register: registerEngine,
    get: (engineId) => ENGINES.get(engineId) ?? null,
    list: () => [...ENGINES.values()],
    readiness({ sessionStore = null, runtimeEvidence = null, evidenceSummary = null } = {}) {
      const engine = ENGINES.get(NATIVE_ENGINE_ID) ?? null;
      let sessionCount = 0;
      let checkpointCount = 0;
      let integrityOk = false;
      let eventCount = 0;
      let actionSnapshotCount = 0;
      if (sessionStore) {
        try {
          const integrity = sessionStore.checkIntegrity();
          sessionCount = integrity.sessionCount;
          integrityOk = integrity.ok === true;
          eventCount = integrity.eventCount ?? 0;
          actionSnapshotCount = integrity.actionSnapshotCount ?? 0;
          checkpointCount = sessionStore.listSessions({ limit: 1000 }).filter((s) => s.lastCheckpointId).length;
        } catch { /* 不可用 */ }
      }
      const runtimeVerified = runtimeEvidence?.status === 'valid'
        && runtimeEvidence.doc?.workerTokenVerified === true
        && runtimeEvidence.doc?.jobMembershipVerified === true;
      return {
        engineId: engine?.engineId ?? NATIVE_ENGINE_ID,
        engineVersion: engine?.engineVersion ?? NATIVE_ENGINE_VERSION,
        engineRegistered: engine !== null,
        committee_native_engine_readiness: engine ? 'registered' : 'missing',
        agent_loop_readiness: sessionCount > 0 ? 'execution_evidence_present' : 'not_verified',
        session_persistence_readiness: sessionCount > 0 && integrityOk ? 'store_integrity_verified' : 'not_verified',
        checkpoint_recovery_readiness: checkpointCount > 0 ? 'evidence_available' : 'not_verified',
        action_persistence_readiness: actionSnapshotCount > 0 ? 'action_snapshot_evidence_present' : 'not_verified',
        context_provenance_readiness: (evidenceSummary?.workEvidenceCount ?? 0) > 0 ? 'source_verification_evidence_present' : 'not_verified',
        work_evidence_readiness: (evidenceSummary?.workEvidenceCount ?? 0) > 0 ? 'finalization_evidence_present' : 'not_verified',
        runtime_execution_readiness: runtimeVerified ? 'verified' : 'not_verified',
        production_readiness: 'not_ready',
        details: { sessionCount, checkpointCount, eventCount, actionSnapshotCount, integrityOk, runtimeVerified, evidenceSummary: evidenceSummary ?? null },
      };
    },
  });
}

function registerEngine(entry) {
  if (!entry || typeof entry.engineId !== 'string' || entry.engineId === '') throw new Error('Engine Registry 需要 engineId');
  if (!['committee_native', 'test_fixture'].includes(entry.engineKind)) throw new Error(`非法 engineKind：${entry.engineKind}`);
  ENGINES.set(entry.engineId, Object.freeze({
    engineId: entry.engineId,
    engineVersion: entry.engineVersion ?? '0.0.0',
    engineKind: entry.engineKind,
    engineBuildHash: entry.engineBuildHash ?? null,
    protocolVersion: entry.protocolVersion ?? ENGINE_PROTOCOL_VERSION,
    supportedCapabilities: Object.freeze([...(entry.supportedCapabilities ?? [])]),
    modelClientContractVersion: entry.modelClientContractVersion ?? '1.0.0',
    toolGatewayContractVersion: entry.toolGatewayContractVersion ?? '1.0.0',
    sessionSchemaVersion: entry.sessionSchemaVersion ?? 2,
    checkpointSchemaVersion: entry.checkpointSchemaVersion ?? 2,
    createdAt: entry.createdAt ?? new Date().toISOString(),
  }));
  return ENGINES.get(entry.engineId);
}
