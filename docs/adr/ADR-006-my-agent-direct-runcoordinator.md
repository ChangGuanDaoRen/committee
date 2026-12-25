> **历史方案（POC-12.3 已退役）**：my-agent Runtime 不再是 Committee 的执行基础，见 ADR-124。

# ADR-006：my-agent 用独立进程直接调用 RunCoordinator

- 状态：已实施（POC-04）
- 日期：2026-12-21
- 范围：技术决策

## 背景

my-agent 提供 `createHostService()`，看起来是最省事的接入点。

## 决策

**不使用 `createHostService()`，而是在独立子进程里直接调用 `runCoordinator`，显式传入只含一个工具的 runtime。**

```js
runtime = { tools: [committeeToolInvokeProxy] }
childRunManager: null
```

## 理由

1. `createHostService()` 会自动创建 `ChildRunManager`，`runCoordinator` 检测到它就向模型注入 `child_run` 工具。
2. 因此「用自定义 runtime 隐藏原生工具」并不能保证模型只看见一个工具——这条路径无法满足 Gateway-only 约束。
3. 同理不调用 `createRuntime()`（加载全套原生工具与 MCP）、不连接任何 MCP Server。

## 代价

- 需要自己管理 Worker 进程生命周期、协议、握手超时、崩溃处理。
- 无法使用 Host Service 的调度与 Runtime Pool（本阶段不需要）。

## 验证

`tests/runtime/my-agent-worker.test.mjs` 的 `MA1` 用真实 my-agent 跑一轮，断言：

```text
fixture.requests[0].toolCount === 1
fixture.requests[0].toolNames === ['committee_tool_invoke']
```

并逐一断言 `read`/`write`/`edit`/`process_run`/`child_run`/`mcp__*` 都不出现。
