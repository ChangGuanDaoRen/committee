# ADR-050：没有经过验证的 OS 级隔离就不开放真实外部工具

- 状态：已实施（POC-10）
- 日期：2026-12-23

## 决策

即使完成了 Obsidian CLI 集成，也不开放：

- 真实 Shell
- 真实 MCP
- 真实网络工具
- 任意文件系统执行

知识库访问 ≠ 任意文件执行权限。POC-09 的 Docker Worker 仍标记
`implemented_not_verified`、`DOCKER_INTEGRATION_NOT_RUN`。

## 理由

1. 知识库读取由 CLI 白名单约束，是**窄能力**；Shell 是**宽能力**，两者不能混淆。
2. 没有 OS 级隔离时，任何「执行」都可能读密钥、改系统、连内网。
3. 「先开了再说」会让安全边界变成一句口号。

## 代价

- Agent 只能做知识工作，不能执行代码。
- 真实工具接入需要后续阶段先验证隔离。

## 验证

KT23/KT24（无执行类工具）、readiness 维度 `external_runtime_execution_readiness = os_isolation_unverified`。
