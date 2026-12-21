// 安全检查项（POC-07）。
//
// 每项检查返回 { id, category, status, detail, blocking }。
// status: ok / warn / fail / locked / not_applicable

/** 检查状态常量。 */
export const CHECK_STATUS = Object.freeze({
  OK: 'ok',
  WARN: 'warn',
  FAIL: 'fail',
  LOCKED: 'locked',
  NOT_APPLICABLE: 'not_applicable',
});

/** 检查分类。 */
export const CHECK_CATEGORIES = Object.freeze([
  'authentication', 'runtime', 'knowledge', 'governance',
  'migration', 'server', 'backup',
]);

function check(id, category, status, detail, { blocking = false } = {}) {
  return { id, category, status, detail, blocking };
}

/**
 * Authentication 检查。
 */
export function checkAuthentication({ authenticator, rootEnrolled = false, passkeyProviderAvailable = false }) {
  const out = [];
  const isTest = authenticator?.testOnly === true;
  const isLocked = authenticator?.providerId === 'unavailable';

  if (rootEnrolled) {
    out.push(check('auth.root', 'authentication', CHECK_STATUS.OK, 'Root 已由用户完成初始化'));
  } else {
    out.push(check('auth.root', 'authentication', CHECK_STATUS.LOCKED,
      'ROOT NOT ENROLLED：未执行 Root 初始化（需用户操作）', { blocking: true }));
  }

  if (isLocked) {
    out.push(check('auth.provider', 'authentication', CHECK_STATUS.LOCKED,
      '认证提供方已锁定：无真实认证', { blocking: true }));
  } else if (isTest) {
    out.push(check('auth.provider', 'authentication', CHECK_STATUS.WARN,
      '当前使用 TestAuthenticator（仅 test_only）', { blocking: true }));
  } else {
    out.push(check('auth.provider', 'authentication', CHECK_STATUS.OK, '真实认证提供方已配置'));
  }

  out.push(check('auth.passkey', 'authentication',
    passkeyProviderAvailable ? CHECK_STATUS.OK : CHECK_STATUS.LOCKED,
    passkeyProviderAvailable ? 'Passkey Provider 可用' : 'Passkey Provider 未实现/未启用'));

  return out;
}

/**
 * Runtime 隔离检查。
 */
export function checkRuntime({ sandboxEnv, adapterList = [] }) {
  const out = [];
  if (!sandboxEnv) {
    out.push(check('runtime.sandbox', 'runtime', CHECK_STATUS.LOCKED,
      '无 Sandbox Provider 信息', { blocking: true }));
    return out;
  }

  if (sandboxEnv.osIsolationAvailable) {
    out.push(check('runtime.sandbox', 'runtime', CHECK_STATUS.OK,
      `OS 级隔离可用（Docker ${sandboxEnv.dockerEngineVersion}）`));
  } else {
    out.push(check('runtime.sandbox', 'runtime', CHECK_STATUS.FAIL,
      `无 OS 级隔离：${sandboxEnv.note}`, { blocking: true }));
  }

  const testOnlyAdapters = adapterList.filter((a) => a.testOnly);
  if (testOnlyAdapters.length > 0) {
    out.push(check('runtime.adapters', 'runtime', CHECK_STATUS.WARN,
      `${testOnlyAdapters.length} 个 Adapter 为 testOnly：${testOnlyAdapters.map((a) => a.adapterId).join(',')}`,
      { blocking: true }));
  } else if (adapterList.length === 0) {
    out.push(check('runtime.adapters', 'runtime', CHECK_STATUS.LOCKED, '未注册任何 Adapter'));
  } else {
    out.push(check('runtime.adapters', 'runtime', CHECK_STATUS.OK,
      `${adapterList.length} 个 Adapter 已注册`));
  }

  return out;
}

/**
 * Knowledge 加密检查。
 */
export function checkKnowledge({ contentStats = null, keyProviderInfo = null, backupEncrypted = false }) {
  const out = [];

  if (contentStats && contentStats.contentCount > 0) {
    const { encryptedCount, plaintextCount, contentCount } = contentStats;
    if (plaintextCount === 0) {
      out.push(check('knowledge.blob', 'knowledge', CHECK_STATUS.OK,
        `${encryptedCount}/${contentCount} 个内容已加密`));
    } else {
      out.push(check('knowledge.blob', 'knowledge', CHECK_STATUS.WARN,
        `${plaintextCount}/${contentCount} 个内容仍是明文（POC-06 遗留，需显式迁移）`,
        { blocking: true }));
    }
  } else {
    out.push(check('knowledge.blob', 'knowledge', CHECK_STATUS.NOT_APPLICABLE, '暂无知识内容'));
  }

  if (keyProviderInfo) {
    if (keyProviderInfo.locked) {
      out.push(check('knowledge.keys', 'knowledge', CHECK_STATUS.LOCKED,
        `Key Provider 锁定：${keyProviderInfo.reason ?? '无安全密钥提供方'}`, { blocking: true }));
    } else if (keyProviderInfo.testOnly) {
      out.push(check('knowledge.keys', 'knowledge', CHECK_STATUS.WARN,
        'Key Provider 为 testOnly（内存密钥，不持久）', { blocking: true }));
    } else {
      out.push(check('knowledge.keys', 'knowledge', CHECK_STATUS.OK,
        `Key Provider: ${keyProviderInfo.providerId}（systemProtected=${keyProviderInfo.systemProtected}）`));
    }
  }

  out.push(check('knowledge.backup', 'knowledge',
    backupEncrypted ? CHECK_STATUS.OK : CHECK_STATUS.WARN,
    backupEncrypted ? '备份已加密' : '备份未加密'));

  // 明确记录：SQLite 尚未加密
  out.push(check('knowledge.sqlite', 'knowledge', CHECK_STATUS.WARN,
    'SQLite 数据库本身未加密（只有 Blob 加密）；元数据为明文', { blocking: true }));

  return out;
}

/**
 * Governance 检查。
 */
export function checkGovernance({ ruleSets = [] }) {
  const out = [];
  const active = ruleSets.filter((r) => r.status === 'active');
  const candidates = ruleSets.filter((r) => r.status === 'candidate' || r.status === 'test_only');

  if (active.length > 0) {
    out.push(check('governance.active', 'governance', CHECK_STATUS.OK,
      `${active.length} 个正式规则已激活`));
  } else {
    out.push(check('governance.active', 'governance', CHECK_STATUS.LOCKED,
      'NO FORMAL GOVERNANCE RULE ACTIVATED：正式治理规则未激活（需用户批准）',
      { blocking: true }));
  }

  out.push(check('governance.candidates', 'governance',
    candidates.length > 0 ? CHECK_STATUS.WARN : CHECK_STATUS.OK,
    candidates.length > 0
      ? `${candidates.length} 个候选规则（仅 test_only）`
      : '无候选规则'));

  return out;
}

/**
 * Migration 检查。
 */
export function checkMigration({ importExecutorLocked = true, pendingManifests = 0 }) {
  const out = [];
  out.push(check('migration.executor', 'migration',
    importExecutorLocked ? CHECK_STATUS.LOCKED : CHECK_STATUS.FAIL,
    importExecutorLocked
      ? 'Import Executor 已锁定（未实现真实导入）'
      : 'Import Executor 可用（不应在未批准时发生）',
    { blocking: importExecutorLocked }));

  out.push(check('migration.pending', 'migration',
    pendingManifests > 0 ? CHECK_STATUS.WARN : CHECK_STATUS.OK,
    pendingManifests > 0 ? `${pendingManifests} 个待审批 Manifest` : '无待审批计划'));

  return out;
}

/**
 * Server 边界检查。
 */
export function checkServer({ mode, tlsEnabled = false, bindHost = '127.0.0.1', apiBoundaryClean = true }) {
  const out = [];

  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(bindHost);
  out.push(check('server.loopback', 'server',
    loopback ? CHECK_STATUS.OK : CHECK_STATUS.FAIL,
    loopback ? `只绑定 loopback（${bindHost}）` : `绑定到非 loopback：${bindHost}`,
    { blocking: !loopback }));

  out.push(check('server.tls', 'server',
    tlsEnabled ? CHECK_STATUS.OK : CHECK_STATUS.WARN,
    tlsEnabled ? 'TLS 已启用' : '无 TLS（仅 loopback 明文 HTTP）', { blocking: true }));

  out.push(check('server.api-boundary', 'server',
    apiBoundaryClean ? CHECK_STATUS.OK : CHECK_STATUS.FAIL,
    apiBoundaryClean ? 'Server 不访问 __internal，所有查询过 Gate'
      : 'Server 仍直接访问内部对象',
    { blocking: !apiBoundaryClean }));

  if (mode === 'production_locked') {
    out.push(check('server.mode', 'server', CHECK_STATUS.LOCKED,
      'production_locked：未配置真实认证，所有写操作拒绝', { blocking: true }));
  } else {
    out.push(check('server.mode', 'server', CHECK_STATUS.WARN,
      'test_only：合成数据模式', { blocking: true }));
  }

  return out;
}

/**
 * Backup 检查。
 */
export function checkBackup({ unifiedBackupAvailable = false, lastBackupAt = null }) {
  const out = [];
  out.push(check('backup.unified', 'backup',
    unifiedBackupAvailable ? CHECK_STATUS.OK : CHECK_STATUS.WARN,
    unifiedBackupAvailable ? '统一备份管理器可用' : '统一备份管理器未实现'));

  out.push(check('backup.last', 'backup',
    lastBackupAt ? CHECK_STATUS.OK : CHECK_STATUS.NOT_APPLICABLE,
    lastBackupAt ? `最近备份：${lastBackupAt}` : '尚无备份记录'));

  return out;
}
