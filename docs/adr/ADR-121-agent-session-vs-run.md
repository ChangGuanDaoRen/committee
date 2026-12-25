# ADR-121：Agent Session 与 Runtime Run 分离

## 状态
Accepted（POC-12.3）

## 决策
- **Agent Session** 表示连续 Agent 工作上下文，持久化于 `agent-sessions.db`，有 `sessionId`、`agentPrincipalId`、`committeeId`、`workId`、`currentRunId`、`sessionVersion`。
- **Runtime Run** 表示一次具体执行生命周期，持久化于 `runtime.db`。
- **Turn** 是一次模型交互，**Tool Invocation** 是一次工具操作；二者进入 Agent Event Journal。
- 一个 Session 可关联多个 Run；POC-12.3 只实现单 Run 检查点恢复。

## 后果
Session 不会因 Run 结束而丢失；Run 的取消/重启不会伪造 Session 状态。
