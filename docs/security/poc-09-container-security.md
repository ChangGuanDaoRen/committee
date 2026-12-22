# POC-09：容器安全说明

> 状态：**代码已实现；真实容器隔离未验证（本机无 Docker Engine）**
> 最后核实：2026-12-22

---

## 1. 威胁模型

| 威胁 | 防护 | 状态 |
|---|---|---|
| Worker 访问宿主机任意文件 | `--read-only` + 只有两个挂载 | 代码已实现，**未验证** |
| Worker 访问其他 Run | 每 Run 独立 workspace + 路径前缀校验 | 代码已实现，**未验证** |
| Worker 联网 | `--network none` | 代码已实现，**未验证** |
| Worker 访问 Docker Socket | 不挂 socket（用 CLI + stdio） | 代码已实现，**未验证** |
| Worker 启动子容器 | 无 socket + `--cap-drop ALL` | 代码已实现，**未验证** |
| Worker 提升权限 | `--user 1000:1000` + `no-new-privileges` + `cap-drop ALL` | 代码已实现，**未验证** |
| Worker 绕过 Bridge | 模型可见工具只有 `committee_tool_invoke` | 代码已实现，**未验证** |
| Worker 伪造 Run 身份 | Parent 只接受自己保存的 Run Context 与 Proof | 代码已实现 |
| Worker 改组织事实 | 容器不能写任何 Store | 代码已实现 |
| Worker 改执行 Journal | 容器不能访问 Journal | 代码已实现 |
| 资源耗尽 | memory / cpus / pids-limit | 代码已实现，**未验证** |

---

## 2. 修复的 fail-open

**POC-07/08 的 `buildDockerArgs` 完全不校验挂载。**

```js
// POC-08（错误）
for (const mount of mounts) {
  args.push('-v', `${mount.hostPath}:${mount.containerPath}:${mode}`);
}
```

任何调用方绕过 `validateSandboxRequest` 就能挂 `/var/run/docker.sock`。

**POC-09 修复**：`buildDockerArgs` 自己先校验，不合规直接抛错。

证据：DW8 逐个断言 `docker.sock` / `.ssh` / 盘根被拒。

---

## 3. 参数清单（逐项断言）

`tests/docker/docker-worker-adapter.test.mjs` DW5/DW6：

**必须存在**：

- `--network none`
- `--read-only`
- `--cap-drop ALL`
- `--security-opt no-new-privileges`
- `--user 1000:1000`
- `--pids-limit` / `--memory` / `--cpus`
- `--pull=never`
- `-i`（stdin 给 Bridge）
- `--workdir /workspace`

**必须不存在**：

- `--privileged`
- `--net=host` / `--network=host`
- 任何含 `docker.sock` 的参数
- 任何含 `/var/run` 的参数
- 任何含 `C:\` 的参数

**挂载数量恰好 2**：`app:ro` + `workspace:rw`。

---

## 4. Bridge 协议安全

| 项 | 实现 |
|---|---|
| 版本校验 | `protocolVersion` 必须匹配 |
| 长度上限 | `MAX_MESSAGE_BYTES` |
| 类型白名单 | `BRIDGE_MESSAGE_TYPE_SET` |
| 通道分离 | stdout 只协议、stderr 只日志 |
| 解析失败 | 只计数，不杀容器 |
| 无工具代理 | 回传明确错误，不放行 |

证据：DW11–DW17。

---

## 5. 构建上下文安全

**硬性排除**（`FORBIDDEN_PATTERNS`）：

`.git` / `.env*` / `*.pem` / `*.key` / `*.p12` / `*.pfx` / `credentials.json` /
`vault.json` / `data/` / `members/` / `sessions/` / `logs/` / `runs/` /
`*.db*` / `*.sqlite*` / `node_modules/` / `*.log` / `.ssh/` / `.aws/` / `.config/`

**白名单制**：不在 `DEFAULT_ALLOWLIST` 的一律不复制。

**双重保护**：
1. 拒绝输出目录位于源目录内（旧项目保持只读）
2. `auditContextForSecrets` 查文件名与内容中的凭据赋值

证据：DW23–DW29。

---

## 6. 未验证的能力（如实）

| 项 | 状态 |
|---|---|
| 真实容器内网络隔离 | **未验证** |
| 真实只读根文件系统 | **未验证** |
| 真实 capability 清空 | **未验证** |
| 真实 no-new-privileges | **未验证** |
| 真实资源限制 | **未验证** |
| 真实宿主机文件不可访问 | **未验证** |
| 真实 Docker Socket 不可见 | **未验证** |
| 容器生命周期（取消/超时/崩溃清理） | **未验证** |
| 容器逃逸防护 | **无法用单元测试证明** |

**本机 Docker 不可用，因此 17 项 `[DOCKER]` 测试全部 skip。**

这是「未执行」，不是「通过」。

---

## 7. 如何真正验证

```bash
# 1. 安装 Docker Desktop / Docker Engine（需你操作，本工具不自动安装）
# 2. 拉取并固定 digest
docker pull node:26-alpine
docker inspect --format '{{index .RepoDigests 0}}' node:26-alpine

# 3. 隔离验证
node scripts/docker-verify.mjs --image '<上面输出的 digest>'

# 4. 集成测试
COMMITTEE_DOCKER_IMAGE='<digest>' npm run test:docker
COMMITTEE_WORKER_IMAGE='<digest>' npm run test:docker-worker
```

---

## 8. 剩余风险

| 风险 | 级别 | 说明 |
|---|---|---|
| Worker 容器化未真实验证 | **High** | 代码完整但无 Docker 环境验证 |
| 容器逃逸（内核漏洞） | **Critical**（若接真实工具） | Docker 隔离不等于绝对安全 |
| 镜像供应链未验证 | **Medium** | 固定 digest 防内容变化，但不验证镜像可信度 |
| 无 OS 级沙箱以外的纵深防御 | **Medium** | 单层隔离 |
| Bridge 协议无加密 | **Low** | stdio 管道，不经网络 |
