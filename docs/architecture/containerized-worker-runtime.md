# 架构：容器化 Worker Runtime（POC-09）

## 1. 分层

```
Runtime Service
  ↓
Dispatcher（Outbox 认领 + 派发）
  ↓
DockerWorkerAdapter（Runtime Adapter 合同）
  ↓
ContainerLauncher（docker run 参数与生命周期）
  ↓
Docker 容器（只跑 bridge/worker.mjs）
  ↓ stdin/stdout
Parent（Tool Gateway）
```

## 2. 为什么用 Docker CLI + stdio

| 方案 | 问题 |
|---|---|
| 挂 `/var/run/docker.sock` 进容器 | 容器内等于宿主机 root，容器逃逸风险极大 |
| 容器内装 docker CLI | 需要 socket，同样问题 |
| 独立 Docker 管理守护进程 | 增加攻击面与运维复杂度 |
| **Docker CLI + stdio** | 容器内无 docker、无 socket、Parent 完全掌控 |

## 3. Bridge 协议

复用 POC-04 的 `bridge/protocol.mjs`：

- 版本号（`BRIDGE_PROTOCOL_VERSION`）
- 消息长度上限（`MAX_MESSAGE_BYTES`）
- 消息类型白名单（`BRIDGE_MESSAGE_TYPES`）
- 严格 JSON 校验

消息类型：

```
bridge.hello / bridge.ready / bridge.shutdown / bridge.error
run.start / run.accepted / run.event / run.completed / run.failed
run.cancel / run.cancelled / run.inspect / run.result
bridge.tool.request / bridge.tool.response
```

**通道分离**：

- `stdout` → 只接受协议 JSONL
- `stderr` → 只当普通日志

协议解析失败只记录（`protocolErrors` 计数），不杀容器——避免误杀正在正常工作的 Worker。

## 4. 容器参数

```
run --pull=never -i --rm
  --network none
  --read-only
  --cap-drop ALL
  --security-opt no-new-privileges
  --pids-limit 128
  --memory 512m
  --cpus 1
  --user 1000:1000
  --tmpfs /tmp:rw,noexec,nosuid,size=64m
  -v <appDir>:/app:ro
  -v <workspace>:/workspace:rw
  --workdir /workspace
  <image>@sha256:<digest>
```

只有两个挂载。`--pull=never` 禁止隐式访问 Docker Hub。

## 5. Workspace

```
<dataDir>/runs/<runId>/workspace    ← 容器可写
<dataDir>/runs/<runId>/artifacts-out ← 容器写 Artifact，Parent 收集
```

- `runId` 白名单正则 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`
- 路径前缀校验（防穿越）
- 容量上限 64 MB
- Artifact 收集：SHA-256 + **拒绝符号链接**

## 6. TLS 与本地服务边界（P8）

本阶段**不引入自签名 HTTPS**。理由：

1. `http://localhost:7801` 是浏览器允许 WebAuthn 的安全上下文例外
2. 自签名证书会带来证书信任问题，收益小于成本
3. 当前只绑定 `127.0.0.1`，外部无法访问

保持的约束：

| 约束 | 状态 |
|---|---|
| 只绑定 `127.0.0.1` | 强制 |
| 固定 Origin 白名单 | 强制 |
| Host 头校验 | 强制 |
| CSRF token | 强制 |
| `SameSite=Strict` | 强制 |
| 非 loopback Host 拒绝 | 强制 |
| 不允许通过配置简单改 bind address | 强制 |

标记：`development_local_only`。

### 6.1 HTTPS 扩展接口（未实现，仅设计）

若将来需要远程访问，必须同时满足：

1. 可信证书（非自签名，或明确告知用户风险）
2. 启用 `Secure` Cookie
3. 重新评估 WebAuthn RP ID（不能是 `localhost`）
4. 重新评估 CSRF / CORS / Origin / Host
5. 重新评估远程管理威胁模型
6. 认证失败限速与审计加强

**本阶段不开放远程访问，不提供配置开关。**

## 7. 模型与网络

本阶段**不接真实模型 API**、不接真实 MCP、容器无网络。

Worker 的模型调用由 Parent 代理（`liveModel: false` 在能力声明中如实标注）。

## 8. 未验证的能力

| 项 | 状态 |
|---|---|
| Worker 真正在容器内运行 | **未验证** |
| 容器内无法访问宿主机文件 | **未验证** |
| 容器内无法联网 | **未验证** |
| 容器内无法启动子容器 | **未验证** |
| Bridge 在真实容器内通信 | **未验证** |
| 容器生命周期（取消/超时/崩溃清理） | **未验证** |
