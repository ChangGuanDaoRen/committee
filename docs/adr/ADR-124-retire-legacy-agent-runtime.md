# ADR-124：旧 Agent Runtime 退役与 Committee 单一执行内核

## 状态
Accepted（POC-12.3）

## 决策
- 删除 `src/runtime/adapters/my-agent/`、my-agent 专属测试、Demo 与 npm 脚本。
- `openCommittee()` 不再接受 `myAgent` 配置，不再加载外部 Runtime。
- `src/runtime/bridge/worker.mjs` 仅作为 Docker 历史模块保留，不再作为默认执行路径；Committee Native Agent Engine 是唯一默认 Agent 执行引擎。
- 旧 POC-04 文档与 ADR-006 标记为历史方案，不再代表当前架构。
- 旧中央目录、旧 Agent 目录仅作为历史迁移来源，允许通过 Committee Migration Domain 离线导入，不得作为运行时或构建依赖。

## 后果
- 构建、安装、测试、CI、启动均不依赖旧目录；
- Engine Bundle 只包含 Committee 自有白名单源码；
- `engine-status` 改为 Committee Native Agent Engine 状态。
