# POC-12：单 Agent 受控执行闭环、Windows 沙箱 Runtime 接入与模型代理体系

> 日期：2026-12-24
> 分支：`feat/poc-12-single-agent-controlled-execution`
> 起始 POC-11.2 HEAD：`c651f09b05946c46b1c4dd630d6886138b68cc52`
> 最终 HEAD：见 `git rev-parse HEAD` / 远程分支顶部（报告回填可能产生尾随 docs 提交）
>
> 最终验收：**`accepted_with_known_limitations`**
>
> Root `NOT ENROLLED`；治理 `NOT ACTIVATED`；`PRODUCTION IMPORT LOCKED`
> 真实 Vault 写入 `live_write_not_verified`
> 真实模型调用：**未执行**（只用 Fake Provider / Loopback Fixture）
> SQLite `sqlite_encryption_unavailable`
> Docker `DOCKER_INTEGRATION_NOT_RUN_OR_FAILED_OUT_OF_SCOPE`

## A. Git

| 项 | 值 |
|---|---|
| 起始 POC-11.2 HEAD | `c651f09b05946c46b1c4dd630d6886138b68cc52` |
| POC-12 分支 | `feat/poc-12-single-agent-controlled-execution` |
| Commit 列表 | 见交付报告 / `git log --oneline c651f09..HEAD` |
| 变更文件 | 见 `git diff --stat c651f09..HEAD` |
| 未提交文件 | 0（交付时） |
| 推送状态 | 独立分支推送，不合并 main / POC-11.2 |

## B. 架构

```text
用户 / 控制台
  → Organization Policy Gate
  → Runtime Policy Gate
  → WorkPackage / Context Manifest
  → Run Store + Outbox
  → ControlledWorkerAdapter
  → WindowsAppContainerSandboxProvider
  → sandbox-launcher.exe（AppContainer + Job Object + 句柄/环境白名单）
  → controlled-worker（Node，零网络）
       ├─ bridge.model.request  → Host Model Broker → Fake Provider
       └─ bridge.tool.request   → Host Tool Proxy → Tool Gateway → Knowledge
  → Artifact Store（outputs/ 校验、SHA-256、原子写入）
  → WorkPackage（linkRun / linkArtifact / submitForReview）
  → 人工复核（knowledge.work.review）
```

关键组件：

| 组件 | 文件 |
|---|---|
| Sandbox Provider | `src/runtime/sandbox/providers/windows-appcontainer-sandbox-provider.mjs` |
| Runtime Adapter | `src/runtime/adapters/controlled-worker/controlled-worker-adapter.mjs` |
| Worker（容器内） | `src/runtime/adapters/controlled-worker/worker-entry.mjs` |
| Model Provider 抽象 | `src/runtime/model/{provider-registry,fake-model-provider,openai-compatible-provider}.mjs` |
| Model Broker | `src/runtime/model/model-broker.mjs` |
| Runtime 接入证据 | `src/runtime/sandbox/windows/runtime-integration-evidence.mjs` |
| 演示 | `scripts/poc-12-demo.mjs` |

## C. 安全

| 项 | 实现 | 测试证据 |
|---|---|---|
| AppContainer | 由 POC-11.2 Launcher 创建；start-record 证明 TokenIsAppContainer | WI1/WI3：`appContainer=true` |
| Job Object | Launcher 在 Resume 前写入 inJob/jobAssigned | WI3：`inJob=true` |
| 句柄继承 | `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`（POC-11.2） | 12 项判据之句柄白名单 PASS |
| 环境变量 | Launcher 白名单（POC-11.2）；Worker 只收到 workspace 参数 | 证据环境隔离 PASS |
| 网络 | AppContainer 零 capability；Worker 不允许指定 endpoint | 网络判据 PASS；MB2 拒绝 endpoint 字段 |
| Workspace | 每 Run 独立 `<runRoot>/<runId>`；只授该目录 | WI1/CW1；清理记录 |
| Provider 凭据 | 只在宿主 Provider 实例；Worker/Broker 返回值无凭据 | LR 系列 + MB2 |
| Model Broker | Run 状态/Provider/请求大小/预算/超时校验 | MB1–MB8；超时 -> outcome_unknown |
| Tool Gateway | Worker 只能 `bridge.tool.request` → Host Proxy → Gateway | CW1 工具调用成功；proof 校验 |
| Run 身份 | 宿主按 runId 重建 ActorContext，不信 Worker 自报 | CW1/WI1 |
| Artifact | outputs/ 普通文件、拒绝链接/目录/超限、SHA-256 | CW4、WI1 |
| 清理 | 正常终态删除 Workspace；outcome_unknown 保留诊断 | demo 步骤 37/38 |
| 故障恢复 | 超时/异常 -> outcome_unknown，不自动重试 | 超时 demo、MB 超时、CW2 |

## D. 测试

| 类别 | 文件数 | 测试数 | Pass | Fail | Skip |
|---|---:|---:|---:|---:|---:|
| Non-Docker | 75 | 1264 | 1264 | 0 | 0（本机 Windows） |
| Runtime | 11 | 121 | 121 | 0 | 0 |
| Sandbox Integration | 1 | 3 | 3 | 0 | 0（Linux 会 skip） |
| Model Broker | 1 | 8 | 8 | 0 | 0 |
| Provider | 1 | 8（Fake/兼容层被 Broker/Adapter 覆盖） | 8 | 0 | 0 |
| Bridge | 1 | 4 | 4 | 0 | 0 |
| Tool Gateway | 既有 gateway 套件 + CW1 | 全部通过 | — | 0 | 0 |
| WorkPackage | 1 + 既有 | 17 | 17 | 0 | 0 |
| Artifact | CW1/CW4/WI1 | 5 | 5 | 0 | 0 |
| Recovery | 既有 Cross-Store 21 | 21 | 21 | 0 | 0 |
| Security | log-redaction + MB 拒绝 | 12 | 12 | 0 | 0 |

（数字来自本机 `npm run test:non-docker` 实测；Linux CI 会跳过 Windows-only 集成测试并如实记录。）

## E. GitHub Actions

**代码+集成完成提交 `0814130` 的 Workflow Run：**
https://github.com/ChangGuanDaoRen/committee/actions/runs/51512693812

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51512693812/job/159197652062 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51512693812/job/159197652405 |
| Docker scope notice | success（仅范围声明，不是 Docker 验证） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51512693812/job/159197652339 |

Windows Job 关键步骤全部 success：`npm ci` → Non-docker tests（1249 pass / 14 skip，
skip 为无证据时显式跳过的 Windows-only 集成测试与平台差异）→ Platform tests（DPAPI）→
Install MinGW → Windows native sandbox tests（12 criteria）→ Windows sandbox status →
**Runtime sandbox integration tests（真实 AppContainer）** → Runtime status → Demos（poc10/11/11:1/11:2/12）→ `git diff --check`。

> 最新分支 HEAD 若为报告回填的 docs 提交，其对应 run 为同一 workflow 的 docs-only 运行；
> 以 Actions 页面为准。Docker 原有失败（`poc09-ci.yml`）未修改、未合并。

## F. 风险清单

### P0

| 风险 | 影响 | 状态 |
|---|---|---|
| 真实模型 Provider 未验证 | 不能声称真实模型可用 | 未执行（Fake only） |
| 生产 Runtime 仍锁定 | 真实 Agent 执行不可用 | production_locked |
| Docker 路径安全失败 | Docker Worker 不可用 | 原样保留 |

### P1

| 风险 | 影响 | 状态 |
|---|---|---|
| 跨用户/跨机器未验证 | 其他环境可能不成立 | UNKNOWN |
| 未做对抗性渗透 | 未知绕过 | UNKNOWN |
| SQLite 明文 | 同用户可读 | 已知 |
| Root/治理未激活 | 无真实组织授权 | 用户决定 |
| 真实 Vault 写入未验证 | 不能声称写入可用 | live_write_not_verified |

### P2

| 风险 | 影响 | 状态 |
|---|---|---|
| Worker 仅支持单轮模型循环 | 复杂任务需扩展 | 已知 |
| Graph 无增量/分页 | 大库性能 | 已知 |
| 对账覆盖仅 Work 域 | 其他域各自报告 | 已知 |

## G. 最终验收结果

**`accepted_with_known_limitations`**

逐项回答：

1. 单 Agent 是否完整执行过：**是**（WI1 / poc12 demo：WorkPackage → Run → 模型 → 工具 → Artifact → Review）。
2. Agent 是否真正运行在 AppContainer：**是**（Launcher start-record `appContainer=true`、`inJob=true`）。
3. Model Broker 是否工作：**是**（2 次请求、预算与用量记录；Fake Provider）。
4. Worker 是否没有网络：**是**（零 capability，网络判据 PASS）。
5. 工具是否全部经过 Tool Gateway：**是**（Worker 只能 `bridge.tool.request`）。
6. Run 是否正确记录：**是**（RunRequested → Dispatch → Accepted → Started → Completed）。
7. Artifact 是否完整：**是**（1 个 result.md，SHA-256 校验）。
8. WorkPackage 是否完成复核闭环：**是**（review_required，Agent 无 review 动作，人工复核后才 complete）。
9. 故障恢复是否可信：**部分可信**（超时 -> outcome_unknown、不自动重试；取消需确认；更多故障注入见 XS 套件）。
10. 是否具备进一步进入 POC-13 的条件：**是，但有已知限制**（真实模型未验证、跨机器未验证、对抗性未做）。

不得把「Fake Provider 通过」写成「真实模型已验证」；不得把「组件级 12 项 PASS」写成「生产 Runtime 已具备生产隔离能力」。
