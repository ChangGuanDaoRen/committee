# ADR-020：Sandbox 用 Docker Provider，且必须运行时验证隔离

- 状态：已实施（POC-07）
- 日期：2026-12-21

## 背景

POC-04 用独立 Worker 进程，但 `child_process.spawn()` **不是安全沙箱**。
需要真正的 OS 级隔离。

## 决策

1. 首选 Docker Linux Container（命名空间隔离）。
2. Provider 合同要求 `verifyIsolation()` **实际探测**，不只看自报字符串。
3. 策略强制：`--network none`、`--read-only`、`--cap-drop ALL`、
   `--security-opt no-new-privileges`、非 root 用户、资源限制。
4. 生产 Registry 拒绝 `testOnly` Provider。
5. Docker 不可用时**生产 Runtime fail-closed**，不回退到普通子进程。

## 理由

1. 自报 `isolationLevel: 'os-container'` 不是证据，必须实际启动容器验证。
2. 普通子进程共享宿主文件系统与网络，不能称为隔离。
3. 回退到「无隔离但能跑」会让安全声明变成谎言。

## 代价

- 本机无 Docker 时生产 Runtime 不可用（这是正确结果）。
- 需要维护 Docker 镜像与容器生命周期。

## 验证

- `SB1`–`SB25`：合同、策略、危险挂载、Docker 参数、诚实报告、fail-closed
- 本机实测：`os-isolation-unavailable`、`SANDBOX_ISOLATION_UNVERIFIED`
