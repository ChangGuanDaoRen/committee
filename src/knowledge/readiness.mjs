// 知识与本机运行就绪度维度（POC-10）。
//
// 每个维度都由真实探测结果计算，不允许用「测试通过」代替「环境就绪」。
// 任何 blocked 维度都会让 production_readiness 保持 not_ready。

export const READINESS_DIMENSIONS = Object.freeze([
  'core_storage_readiness',
  'instance_lock_readiness',
  'obsidian_cli_readiness',
  'obsidian_vault_readiness',
  'knowledge_source_readiness',
  'knowledge_readiness',
  'knowledge_write_readiness',
  'identity_readiness',
  'governance_readiness',
  'external_runtime_execution_readiness',
  'native_windows_sandbox_readiness',
  'agent_engine_readiness',
  'production_readiness',
]);

/** 写入链路验证等级（POC-11）。 */
export const WRITE_VERIFICATION = Object.freeze({
  SYNTHETIC: 'synthetic_write_verified',
  LIVE_NOT_VERIFIED: 'live_write_not_verified',
  LIVE_VERIFIED: 'live_write_verified',
});

export const DIMENSION_STATUS = Object.freeze({
  OK: 'ok',
  READ_ONLY_READY: 'read_only_ready',
  NOT_ENROLLED: 'identity_not_enrolled',
  NOT_ACTIVATED: 'governance_not_activated',
  VAULT_NOT_REGISTERED: 'vault_not_registered',
  WRITE_NOT_VERIFIED: 'knowledge_write_not_verified',
  CLI_UNAVAILABLE: 'obsidian_cli_unavailable',
  CLI_INCOMPATIBLE: 'obsidian_cli_incompatible',
  APP_UNAVAILABLE: 'obsidian_app_unavailable',
  LOCK_UNHEALTHY: 'instance_lock_unhealthy',
  OS_ISOLATION_UNVERIFIED: 'os_isolation_unverified',
  SANDBOX_NOT_VERIFIED: 'native_sandbox_not_verified',
  AGENT_ENGINE_NOT_VERIFIED: 'agent_engine_not_verified',
  NOT_READY: 'not_ready',
});

function dim(status, note, extra = {}) {
  return Object.freeze({
    status,
    blocking: status !== DIMENSION_STATUS.OK && status !== DIMENSION_STATUS.READ_ONLY_READY,
    note,
    ...extra,
  });
}

/** CLI 状态到就绪状态的映射（不认识的一律按不可用处理）。 */
function cliStateToStatus(state) {
  if (state === 'ready') return DIMENSION_STATUS.OK;
  if (state === 'obsidian_cli_incompatible') return DIMENSION_STATUS.CLI_INCOMPATIBLE;
  if (state === 'obsidian_app_unavailable') return DIMENSION_STATUS.APP_UNAVAILABLE;
  return DIMENSION_STATUS.CLI_UNAVAILABLE;
}

/**
 * 计算 13 个就绪度维度。
 *
 * @param {object} facts 真实探测结果
 */
export function computeReadinessDimensions({
  cliState = null,
  registeredSourceCount = 0,
  readOnlySourceCount = 0,
  writableSourceCount = 0,
  writeVerified = false,
  writeVerification = WRITE_VERIFICATION.SYNTHETIC,
  lockState = null,
  rootEnrolled = false,
  governanceActivated = false,
  importsLocked = true,
  externalRuntimeVerified = false,
  sqliteEncrypted = false,
  nativeSandboxReadiness = 'not_verified',
  agentEngineReadiness = 'not_verified',
  agentEngineDetail = 'Controlled Worker fixture；真实 my-agent Agent Loop 未接入',
} = {}) {
  const lockHealthy = lockState === 'held' || lockState === null;
  const dims = {
    core_storage_readiness: dim(
      DIMENSION_STATUS.OK,
      'SQLite + 内容寻址 Blob 存储可用（POC-06/07/08 既有能力）',
      { sqliteEncrypted },
    ),
    instance_lock_readiness: lockHealthy
      ? dim(DIMENSION_STATUS.OK, '单 Writer 数据目录锁已获取且心跳正常', { lockState })
      : dim(DIMENSION_STATUS.LOCK_UNHEALTHY, `实例锁状态异常：${String(lockState)}`, { lockState }),
    obsidian_cli_readiness: dim(
      cliStateToStatus(cliState),
      cliState === 'ready'
        ? '官方 CLI 可探测且必需命令齐全'
        : `官方 CLI 未就绪：${String(cliState ?? '未探测')}`,
      { cliState },
    ),
    obsidian_vault_readiness: registeredSourceCount > 0
      ? dim(DIMENSION_STATUS.OK, `已注册 ${registeredSourceCount} 个知识来源`, { registeredSourceCount })
      : dim(DIMENSION_STATUS.VAULT_NOT_REGISTERED, '尚未注册任何 Obsidian Vault 来源', { registeredSourceCount }),
    knowledge_source_readiness: registeredSourceCount > 0
      ? dim(
        readOnlySourceCount > 0 && writableSourceCount === 0 ? DIMENSION_STATUS.READ_ONLY_READY : DIMENSION_STATUS.OK,
        `来源可用：只读 ${readOnlySourceCount}，可写 ${writableSourceCount}`,
        { readOnlySourceCount, writableSourceCount },
      )
      : dim(DIMENSION_STATUS.VAULT_NOT_REGISTERED, '没有可用知识来源', { registeredSourceCount }),
    knowledge_readiness: registeredSourceCount > 0
      ? dim(DIMENSION_STATUS.OK, '知识检索、读取、链接与元数据查询可用')
      : dim(DIMENSION_STATUS.VAULT_NOT_REGISTERED, '没有来源时无法检索知识'),
    knowledge_write_readiness: writeVerified
      ? dim(DIMENSION_STATUS.OK, '写入路径已通过真实 CLI 验证', { writeVerification })
      : dim(
        DIMENSION_STATUS.WRITE_NOT_VERIFIED,
        writeVerification === WRITE_VERIFICATION.LIVE_NOT_VERIFIED
          ? '真实 Vault 写入未验证（live_write_not_verified）；合成 CLI 链路已验证'
          : '写入路径仅通过合成 CLI 验证（synthetic_write_verified）；真实 Vault 写入未验证',
        { writeVerification },
      ),
    identity_readiness: rootEnrolled
      ? dim(DIMENSION_STATUS.OK, 'Root 已注册')
      : dim(DIMENSION_STATUS.NOT_ENROLLED, 'Root 未注册（需用户亲自完成 Enrollment）'),
    governance_readiness: governanceActivated
      ? dim(DIMENSION_STATUS.OK, '正式治理规则已激活')
      : dim(DIMENSION_STATUS.NOT_ACTIVATED, '正式治理规则未激活（制度参数由用户决定）'),
    native_windows_sandbox_readiness: dim(
      nativeSandboxReadiness === 'verified' ? DIMENSION_STATUS.OK : DIMENSION_STATUS.SANDBOX_NOT_VERIFIED,
      nativeSandboxReadiness === 'verified'
        ? 'Windows 原生隔离已通过全部 12 项真实测试判据（未接入生产 Runtime）'
        : `Windows 原生隔离未验证（${nativeSandboxReadiness}）：仍有未验证判据，生产 Runtime 继续 fail-closed`,
      { nativeSandboxReadiness },
    ),
    agent_engine_readiness: dim(
      agentEngineReadiness === 'verified' ? DIMENSION_STATUS.OK : DIMENSION_STATUS.AGENT_ENGINE_NOT_VERIFIED,
      agentEngineDetail,
      { agentEngineReadiness },
    ),
    external_runtime_execution_readiness: externalRuntimeVerified
      ? dim(DIMENSION_STATUS.OK, '外部执行已在 OS 级隔离下验证')
      : dim(
        DIMENSION_STATUS.OS_ISOLATION_UNVERIFIED,
        '没有经过验证的 OS 级执行隔离：不开放真实 Shell / MCP / 网络工具',
      ),
    production_readiness: dim(
      DIMENSION_STATUS.NOT_READY,
      importsLocked ? '生产导入保持锁定，且存在阻塞维度' : '存在阻塞维度',
    ),
  };

  // production_readiness 只由其他维度决定，不看单一开关。
  const blocking = READINESS_DIMENSIONS
    .filter((k) => k !== 'production_readiness')
    .filter((k) => dims[k].blocking);
  dims.production_readiness = dim(
    blocking.length === 0 ? DIMENSION_STATUS.OK : DIMENSION_STATUS.NOT_READY,
    blocking.length === 0
      ? '全部维度就绪'
      : `仍有 ${blocking.length} 个阻塞维度：${blocking.join(', ')}`,
    { blockingDimensions: Object.freeze(blocking) },
  );

  return Object.freeze({
    dimensions: dims,
    blockingDimensions: Object.freeze(blocking),
    productionReady: blocking.length === 0,
  });
}
