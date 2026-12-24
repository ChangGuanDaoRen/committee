# POC-12.1 安全审计

> 最后核实：2026-12-24

## 已实现/有测试

| 边界 | 实现 | 测试 |
|---|---|---|
| 启动证明不可伪造 | proof 文件在 Workspace 外 + nonce + launcherPid + SID | WI4；EV1–EV4 |
| 进程终止可验证 | wait exit + PID 检查；`child.killed` 不算 | CL1；demo 清理 |
| Run 级取消 | AbortController + 活跃请求排空 | CL1 |
| Model 预算并发 | UsageLedger 预留/结算/幂等 | UL1–UL6 |
| Provider SSRF | DNS A/AAAA 全量校验、私有地址拒绝、IP pinning | PS1–PS4 |
| Provider Abort | 底层 request destroy | PS6 |
| 凭据隔离 | credentialProvider 闭包；describeCapabilities 只报 configured | 代码审计；日志测试 |
| Tool 可信参数 | Parent 重建 committeeId/resource；禁止字段拒绝 | CW5 |
| WorkPackage 预绑定 | 派发前 linkRun；失败 blocked | WP-RUN2 |
| Criteria 证据 | 持久化、冻结、评估；Agent 不能 complete | WC1–WC4 |
| Artifact | 进程退出后 Parent 重算 Hash/大小 | CW1/CW4/WI1 |

## 明确未验证 / 风险

- 真实 my-agent Agent Loop **未接入**：`agent_engine_readiness=agent_engine_not_verified`。
- 真实模型 API 未调用；OpenAI-compatible Provider 仅本地 Fixture/单元测试。
- 真实 Vault 写入 `live_write_not_verified`。
- Root `NOT ENROLLED`；Governance `NOT ACTIVATED`；Production Import `LOCKED`。
- SQLite 全库明文（`sqlite_encryption_unavailable`）。
- Docker 既有真实失败保留（DNS 未隔离、宿主敏感路径可见、rootfs UNKNOWN、DW9/DW10）。
- 未做跨用户/跨机器/对抗性渗透。
- 证据 HMAC key 为本机文件（0600），不是 DPAPI 生产密钥；测试可替换。
- `SID` 由 Launcher 的 AppContainer profile 提供（`sidSource=launcher-profile`）；
  子进程 Token SID 查询在 MinGW 下不可靠，未宣称 Token SID 二次比对成功。
