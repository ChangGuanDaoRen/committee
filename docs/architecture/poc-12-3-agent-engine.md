# POC-12.3 Agent Engine 架构

## 1. 边界

| 层 | 负责 | 不负责 |
|---|---|---|
| Organization / Governance | Principal、Membership、Mandate、Committee、Policy、WorkPackage、Review | 模型循环、工具实现 |
| Runtime | Sandbox 生命周期、Model Broker、Tool Gateway、取消、Artifact、Run 事实 | 任务理解、上下文构建 |
| Agent Engine | 上下文、模型调用、Action、工具决定、多轮循环、Session/Checkpoint | 权限判定、网络、Shell、任意文件 |

模型看到的授权只是上下文；最终授权由 Host Policy Gate 与 Tool Gateway 重新判定。

## 2. Engine 运行位置

Engine 源码位于 `src/agent-engine/`，随 Engine Bundle 白名单复制到 Worker Workspace 的 `agent-engine/`。Worker 通过 `vm.SourceTextModule` 从 Workspace 加载（避免 AppContainer 对盘符根目录的 realpath 限制）；非 AppContainer 测试可直接动态 import。

## 3. 生命周期

```
WorkPackage(ready)
  → Supervisor.requestRun (RunRequested + Outbox)
  → Supervisor.dispatchRun (Adapter prepare → DispatchStarted → Worker Accepted)
  → AgentEngine.run (Context → Model → Action → Tool → ... → Final)
  → Adapter monitor (Worker exit 验证 → Artifact 收集 → Workspace 清理)
  → RunCompleted / RunFailed / RunOutcomeUnknown
  → WorkPackage submitForReview → Independent Review → completed
```

## 4. Session / Checkpoint

- Session Store：`agent-sessions.db`，事件表 append-only，事件 ID 幂等，sequence 每 Session 递增。
- Checkpoint：Conversation Hash、Tool IDs、Model Request IDs、Budget、Deadline、Engine Build Hash。
- 恢复由 `CheckpointManager.evaluate()` 判定：`resume` / `quarantine` / `fresh`；不自动执行副作用。

## 5. Engine Registry

`src/agent-engine/engine/engine-registry.mjs` 记录 engineId/version/kind/buildHash/protocol/契约版本。Readiness 分为：
- `committee_native_engine_readiness`
- `agent_loop_readiness`
- `session_persistence_readiness`
- `checkpoint_recovery_readiness`
- `runtime_execution_readiness`
- `production_readiness`

Readiness 由 Session/Checkpoint/Runtime Evidence 计算，配置不能把 `not_verified` 改成 `verified`。
