# ADR-033：Worker 必须运行在容器内，且容器不拥有任何权限

- 状态：已实施（POC-09，代码完成；真实验证待 Docker）
- 日期：2026-12-22

## 背景

POC-04 的 Worker 是 `child_process.spawn` 的独立进程。独立进程**不是安全沙箱**：
共享宿主文件系统、网络、进程表。

## 决策

1. Worker 运行在 Docker 容器内。
2. 用 Docker CLI + stdin/stdout 做 Bridge，**不挂 Docker Socket**。
3. 容器不拥有：组织权限、工具权限、数据库连接、模型 API、MCP、启动子容器的能力。
4. 容器只能写自己的 workspace。
5. 容器内模型可见工具只有 `committee_tool_invoke`。
6. 无 Docker 时 **fail-closed**，绝不退化成本机进程。

## 理由

1. 独立进程无法阻止 Worker 读 `/etc/shadow`、连数据库、访问内网。
2. 挂 Docker Socket 等于给容器宿主机 root。
3. CLI + stdio 让 Parent 完全掌控生命周期，容器内无任何 Docker 相关能力。
4. 退化成本机进程会让「隔离」声明变成谎言。

## 代价

- 需要 Docker 环境；无 Docker 时生产 Runtime 完全不可用（正确行为）。
- 每次 Run 启动容器有开销（约数百毫秒）。
- 需要维护镜像构建与供应链记录。

## 验证

- 参数层面：DW5–DW8（安全开关与禁止项逐项断言）
- 真实隔离：DW35–DW36（**本机 skip**，需 Docker）
