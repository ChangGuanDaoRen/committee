# ADR-120：Committee Native Agent Engine

## 状态
Accepted（POC-12.3）

## 背景
POC-12.2 仍以 Controlled Worker 的确定性 fixture 作为 Agent Loop；真实 Agent Engine 依赖旧项目 `my-agent`，且许可证缺失。POC-12.3 要求 Committee 自身拥有完整 Agent 运行时。

## 决策
在 `src/agent-engine/` 实现 Committee 自有 Agent Engine：
- `engine/agent-loop.mjs`：真正多轮 Agent Loop（模型 → Action → Tool → 继续推理 → Final）；
- `context/context-builder.mjs`：System Policy / Task / Source / History / Tool Result 分区；
- `model/model-client.mjs`：所有模型请求经 Host Model Broker；
- `tools/agent-tool-registry.mjs`：仅暴露 Parent 注入工具，实际授权仍由 Tool Gateway 决定；
- `sessions/`：Agent Session、Event Journal、Checkpoint；
- `prompts/system-policy.mjs`：固定系统政策，来源内容永远是不可信数据。

Engine 不直接访问网络、不执行 Shell、不读写任意文件系统。

## 后果
- Committee 不再依赖旧中央目录或旧 Agent 目录；
- Engine 与 Runtime Adapter 解耦：Engine 可在 Controlled Worker/Process Sandbox 内运行；
- Fixture 只能作为测试 Provider/测试 Engine，不得冒充生产引擎。
