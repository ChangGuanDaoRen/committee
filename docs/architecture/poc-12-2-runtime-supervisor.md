# 架构：POC-12.2 Runtime Supervisor 与事实闭环

> 最后核实：2026-12-24

## 1. 取消状态机（Parent 判定）

```text
cancellation_requested
  → worker_acknowledged
  → host_requests_draining
  → host_requests_drained
  → process_tree_terminating
  → process_tree_terminated
  → cancellation_confirmed
```

Worker 的 `confirmed/drained` 只是辅助证据。Parent 还必须确认：
Host 活跃 Model/Tool 请求已排空、无不可取消的副作用 Tool、Launcher 退出、
Worker PID 消失、无 terminationUnknown。任一条件不满足 → `outcome_unknown`。

## 2. 两阶段终止与 Artifact 收集

```text
阶段 A stopSandbox: 停止 Bridge → 等待 Launcher exit → 验证 Worker PID 消失；保留 Workspace/Proof
阶段 B collect:    仅阶段 A 成功后 Parent 读取 outputs/、重算 SHA-256/大小/MIME
阶段 C finalize:   Artifact 入库后删除 Workspace/Proof；终止未知则保留所有权
```

`destroySandbox()` 在终止未知时返回 `destroyed:false, ownershipRetained:true`，
不删除 Sandbox Map 记录、Proof 或诊断 Workspace；`close()` 亦保留未解决记录。

## 3. Model Broker 幂等与杠杆

`inFlight`/`completed` 阻止同一 `runId::requestId` 重复调用 Provider；
Ledger 按 `reserved → dispatch_started → settled/failed/unknown` 持久化。
文件损坏/保存失败 fail-closed；重启恢复把 `dispatch_started` 未结算请求保守转 UNKNOWN，
不自动重发。Budget 输入严格非负整数校验。

## 4. Runtime Admission

`startRun` 同步预留并发槽位（默认 1），`requestIndex` 从持久化 Run 的
`requestId` 恢复。`onRunCreated` 失败时 Outbox blocked + RunFailed，严禁派发。

## 5. Evidence 与 Readiness

- `launcher_appcontainer_profile` / `launcher-reported` 与
  `workerTokenVerified` / `jobMembershipVerified` 明确分离。
- 当前 Windows MinGW 工具链下 Parent 未独立查询 Worker Token/SID 与精确 Job 归属，
  因此 `external_runtime_execution_readiness` 不再因 launcher-reported 自动 ok，
  如实保持 `os_isolation_unverified`；`native_windows_sandbox_readiness` 仍为组件级 12/12 verified。
- Execution Build Manifest 覆盖全部影响执行安全边界的模块。

## 6. Runtime Supervisor（已实现）

`runtimeExecution.supervisor` 提供 `requestRun` / `dispatchRun` / `watchRun` /
`waitForRun` / `reconcileRun`，把 Run 创建与 Adapter 执行等待解耦；`startRun`
保留为兼容包装器。`reconcileRun` 对 Dispatching/Accepted/Running 的 Run 只报告
隔离（quarantine_unknown），绝不自动重新派发。
