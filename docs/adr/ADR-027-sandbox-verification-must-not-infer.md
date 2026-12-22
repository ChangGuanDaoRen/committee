# ADR-027：隔离验证不得从探测失败推断安全成立

- 状态：已实施（POC-08）
- 日期：2026-12-22

## 背景

POC-07 的 `verifyIsolation()`：
- 用 `ping` 是否存在判断网络隔离（容器没装 ping 就误判成功）
- 命令失败就推断安全属性成立
- 只验证 3 项就声称完整隔离
- 用 `alpine:3` 可变标签

## 决策

1. 13 项判据，每项四态：`ok` / `fail` / `unknown` / `skipped`。
2. **探测失败记 `unknown`，绝不记 `ok`。**
3. 只有全部 `ok` 才 `verified: true`；任一 `unknown` 阻止通过。
4. 网络判据读 `/proc/net/route` 与 `/etc/resolv.conf`，不依赖外部工具是否存在。
5. capability / no-new-privileges / 资源限制读内核状态（`/proc/self/status`、cgroup）。
6. 镜像必须固定 `@sha256:` digest；拒绝可变标签。
7. 所有 `docker run` 带 `--pull=never`，禁止自动拉取。
8. Docker 不可用时生产 Runtime fail-closed，**不退化为本机进程**。

## 理由

1. 「命令失败」有无数种原因（工具缺失、权限、超时），无法区分是否安全属性成立。
2. `unknown` 是诚实的表达；把它当 `ok` 就是伪造证据。
3. 内核状态（`CapEff`、`NoNewPrivs`、cgroup）是配置是否生效的直接证据。

## 代价

- 本机无 Docker 时全部 13 项 `unknown`，生产 Runtime 完全不可用（正确行为）。
- 需要维护多套 cgroup v1/v2 解析。

## 验证

- `tests/sandbox/sandbox-verifier.test.mjs`（40 项）：每项的 ok/fail/unknown 三态解析
- `tests/sandbox/docker-integration.test.mjs`（15 项）：真实 Docker 验证，本机 skip
