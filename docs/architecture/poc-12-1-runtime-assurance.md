# 架构：POC-12.1 受控 Agent 运行时加固

> 最后核实：2026-12-24

## 1. 执行控制

```text
RuntimeService
  ├─ WorkPackage 预绑定（WorkExecution link，先于派发）
  ├─ Run Store / Outbox
  └─ ControlledWorkerAdapter
       └─ RunExecutionControl（每 Run）
            ├─ AbortController（Run 级，不共享）
            ├─ deadlineAt（Run.createdAt + budget.maxWallClockMs）
            ├─ activeModelRequests / activeToolRequests
            ├─ bridge（existingChild）
            └─ sandboxProvider（Launcher 进程所有者）
```

- `WindowsAppContainerSandboxProvider.startSandbox()` 创建并持有真实 Launcher 进程；
  Bridge 使用 `existingChild` 接管其 stdio，不再二次 spawn。
- `terminateSandbox()` 发送停止、等待 `exit`、验证 Worker PID 消失；
  `child.killed` 不作为退出证据。无法确认时返回 `terminationUnknown`。
- Workspace 只在进程退出、文件句柄释放后由 Parent 收集 Artifact，然后删除。
- `outcome_unknown` 保留诊断目录，但进程必须已终止。

## 2. 可信启动证明

- 证明文件路径：`runRoot/<runId>.start-proof-<nonce>.json`，位于 Worker ACL 之外。
- Launcher 在 `ResumeThread` 前验证：`TokenIsAppContainer`、Job 归属、PID、
  `launcherPid`、nonce、runId、workspace、job 配置指纹。
- Parent 独立读取并校验；Worker 的 stdout 或 Workspace 内伪造文件不构成证据。
- 每 Run 再写 `runtime-integration/<runId>.json`，HMAC-SHA256 签名，绑定
  Execution Build Manifest / adapter / engine / provider registry / tool proxy。

## 3. Model Broker

- `UsageLedger` 按 requestId 先预留后结算；并发请求不能穿透预算。
- Run Deadline 来自持久化 `Run.createdAt`，不由 Worker 修改。
- Provider Attempt（成功/失败/未知）全部记录；Ledger 可持久化/恢复。
- Token 估算按 UTF-8 字节 / 3；Provider usage 严格验证，否则标记 estimated。
- AbortSignal 从 Broker 传到 Provider 及底层 socket。

## 4. Tool Gateway

- Worker 唯一可见工具：`committee_tool_invoke`。
- Worker 只发送 `toolId + args`；`committeeId/resource/proof/principalId/...`
  由 Parent 按 Run 可信上下文重建；出现在 args 中直接拒绝。
- Tool 调用次数由 Parent 在进入 Gateway 前计数；失败也计入 Attempt。

## 5. WorkPackage

- `WorkPackage → Run` 在 `RuntimeService` 真实派发前通过
  `workPackageService.linkRun()` 绑定；绑定失败 → Outbox blocked + RunFailed，
  绝不产生 Worker 副作用。
- Acceptance Criteria 持久化在 work_package；prepare 时冻结定义，status 可评估。
- `submitForReview` 评估确定性 criteria；`complete` 需要独立 `knowledge.work.review`，
  Agent 无该动作，不能自批。

## 6. 证据层

四层 readiness 分离：

1. `native_windows_sandbox_readiness`（12 项隔离判据）
2. `external_runtime_execution_readiness`（Runtime 真实接入证据）
3. `agent_engine_readiness`（本轮为 `agent_engine_not_verified`：Fixture，不是 my-agent）
4. `production_readiness`（始终受身份/治理/数据保护约束）
