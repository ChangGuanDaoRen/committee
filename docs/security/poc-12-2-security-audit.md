# POC-12.2 安全审计

> 最后核实：2026-12-24

## 已修复（P0/P1）

| 缺陷 | 修复 | 测试 |
|---|---|---|
| Worker 自报取消即可标记 cancelled | Parent 检查活跃请求 + 进程树终止 | CL1/CL2 |
| 终止未知时删除 Sandbox 所有权 | 两阶段 stop/finalize；保留 Map/Proof/Workspace | CL2；provider stopSandbox |
| Artifact 在 PID 验证前收集 | stop → collect → finalize | WI1；demo 40/41 |
| 同一 requestId 重复调用 Provider | Broker inFlight/completed + dispatch_started 持久化 | BI1–BI5 |
| Ledger 损坏/保存失败静默 | LedgerStoreError；fail-closed | BI3/BI4 |
| 非法 Budget 可能绕过 | validateBudget 严格整数和总量约束 | UL1–UL6 |
| Bridge Waiter 泄漏/abort 失效 | 立即 reject；race 清理全部 waiter | BF1/BF2 |
| 协议违规只记录 | onProtocolViolation → outcome_unknown + kill | BF3 |
| WorkLinkAdded linkId 不一致 | 使用 Store 实际 linkId；重复 link 不生成伪事件 | WC5 |
| Criteria 仅检查记录存在 | artifactVerifier/toolInvocationLookup 真实回调 | WC1–WC5 |
| Provider IP/端口过滤不完整 | 文档/TEST-NET/共享/IPv6 转换地址 + 443 限制 | PS1–PS8 |
| Launcher-reported Token/Job 当真实验证 | 拆分 workerTokenVerified/jobMembershipVerified，未验证不 ok | runtime-status；readiness |

## 明确未验证 / 生产边界

- 真实 my-agent Agent Loop **未接入**，license 缺失（`C:\tools\my-agent` 无 LICENSE 文件，
  package.json 无 license 字段），按准入规则禁止复制源码；`agent_engine_readiness=not_verified`。
- Worker Token/SID 与精确 Job 归属的 Parent 独立 Win32 查询未实现（MinGW 无法可靠读取子进程
  TokenAppContainerSid），不得把 launcher-profile SID 冒充真实 Worker Token SID。
- Evidence HMAC key 为本机文件密钥（0600），非生产 DPAPI 密钥。
- 真实模型 API、真实 Vault 写入、Root Enrollment、Governance Activation、Production Import 均锁定。
- SQLite 明文；Docker 既有真实失败保留。
- 跨用户/跨机器/对抗性渗透未执行。
