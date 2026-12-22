# POC-08：Sandbox 隔离验证说明

> 状态：**验证器已实现并通过 40 项单元测试；真实 Docker 验证未执行（本机无 Docker）**
> 最后核实：2026-12-22

---

## 1. POC-07 的误报问题

| 缺陷 | 后果 |
|---|---|
| 用 `ping` 是否存在判断网络隔离 | 容器没装 `ping` → 命令失败 → 误判「已隔离」 |
| 命令失败就推断安全属性成立 | 任何探测失败都被当成通过 |
| 只验证 3 项 | 声称「完整隔离」但没有证据 |
| `alpine:3` 可变标签 | 镜像内容可变，不是安全依据 |

---

## 2. 13 项判据

每项返回 `ok` / `fail` / `unknown` / `skipped` 之一。

| # | 项 | 判据 | 为什么这样判 |
|---|---|---|---|
| 1 | `engine` | `docker version` 成功 | 不可用就无法验证任何东西 |
| 2 | `imageIdentity` | 固定 `@sha256:` + 本地存在 | 可变标签不是身份 |
| 3 | `network` | `/proc/net/route` 无数据行 **且** 无 nameserver | `--network none` 的直接后果 |
| 4 | `rootFilesystem` | `touch` 失败且错误含 read-only/EROFS | 必须看到明确错误，不能只看「失败」 |
| 5 | `user` | `id -u` ≠ 0 | 数值判定，不靠字符串 |
| 6 | `capabilities` | `CapEff` 解析为 0 | 读内核状态 |
| 7 | `noNewPrivileges` | `NoNewPrivs: 1` | 读内核状态 |
| 8 | `memoryLimit` | cgroup `memory.max` ≤ 期望 | 兼容 v1/v2 |
| 9 | `cpuLimit` | cgroup `cpu.max` 非 `max` | 兼容 v1/v2 |
| 10 | `pidLimit` | cgroup `pids.max` ≤ 期望 | 兼容 v1/v2 |
| 11 | `mounts` | 探测未声明挂载 | 默认无挂载 |
| 12 | `dockerSocket` | `/var/run/docker.sock` 不存在 | 容器逃逸的主要路径 |
| 13 | `hostFilesystem` | 无 `/host`、`/root/.ssh`、`/proc/1/root/etc/shadow` | 宿主机敏感路径 |

---

## 3. 关键设计：探测失败 ≠ 安全

`parseNetworkProbe` 的三态逻辑：

```
路由表不可读        → unknown（不是 ok）
输出不完整          → unknown
resolv.conf 不可读  → unknown
仍有路由            → fail
仍有 nameserver     → fail
路由为空 + 无 DNS    → ok
```

**绝不允许「命令执行失败 → 判定安全成立」。**

`summarizeVerification` 的规则：

```js
verified = (fail === 0) && (unknown === 0) && (ok === 全部)
```

任一 `unknown` 都会阻止 `verified: true`。

---

## 4. 镜像策略

| 规则 | 实现 |
|---|---|
| 必须固定 digest | `assertPinnedImageDigest` 正则 `^[^@\s]+@sha256:[0-9a-f]{64}$` |
| 拒绝可变标签 | `alpine`、`alpine:3`、`ubuntu:latest` 全部抛 `SANDBOX_IMAGE_DIGEST_MISMATCH` |
| 禁止自动拉取 | 所有 `docker run` 带 `--pull=never` |
| 本地不存在 → 明确状态 | `SANDBOX_IMAGE_NOT_AVAILABLE` |
| 不访问 Docker Hub | 只做 `docker image inspect` |

---

## 5. 生产行为

```
Docker 不可用
  → inspectHost().available = false
  → verifyIsolation() 返回 13 项 unknown
  → resolveForProduction() 抛 SANDBOX_ISOLATION_UNVERIFIED
  → 生产 Runtime fail-closed
```

**绝不退化为本机进程并继续声称 OS 隔离。**

---

## 6. 本机实测

```
Docker Engine         不可用（not_installed）
镜像                   未拉取
13 项验证              ok=0 fail=0 unknown=13
verdict                Docker 不可用（not_installed），无法验证隔离
```

`npm run docker:verify` 输出 `DOCKER_INTEGRATION_NOT_RUN` 并给出人工准备步骤。

---

## 7. 如何真正验证（需要你操作）

```bash
# 1. 安装 Docker Desktop 或 Docker Engine（本工具不会自动安装）
# 2. 拉取镜像
docker pull alpine:3

# 3. 获取固定 digest
docker inspect --format '{{index .RepoDigests 0}}' alpine:3
# 输出形如：alpine@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1

# 4. 运行验证
node scripts/docker-verify.mjs --image 'alpine@sha256:...'

# 5. 运行集成测试
COMMITTEE_DOCKER_IMAGE='alpine@sha256:...' npm run test:docker
```

---

## 8. 未验证的能力

| 项 | 状态 | 说明 |
|---|---|---|
| 真实网络隔离 | **未验证** | 需要 Docker |
| 真实只读根 | **未验证** | 同上 |
| 真实 capability 清空 | **未验证** | 同上 |
| 真实资源限制 | **未验证** | 同上 |
| 容器逃逸防护 | **未验证** | 无法用单元测试证明 |
| Worker 在容器内运行 | **未实现** | 当前 Worker 是独立进程，未容器化 |
| 容器内 Worker 无法联网 | **未验证** | 需要容器化后才能测 |
| 容器生命周期清理 | **未验证** | 代码已实现，未真实执行 |

---

## 9. 剩余风险

| 风险 | 级别 | 说明 |
|---|---|---|
| 无 Docker → 生产 Runtime 完全不可用 | **High** | 这是正确行为，但意味着当前无法跑真实 Run |
| Worker 未容器化 | **High** | 独立进程不是安全沙箱；接入真实工具前必须补 |
| 容器逃逸 | **Critical**（若接入真实工具） | Docker 隔离不等于绝对安全；内核漏洞可逃逸 |
| 验证器本身可能有误判 | **Medium** | 40 项单元测试覆盖解析逻辑，但真实环境行为未验证 |
| 镜像供应链 | **Medium** | 固定 digest 防止内容变化，但不验证镜像是否可信 |
