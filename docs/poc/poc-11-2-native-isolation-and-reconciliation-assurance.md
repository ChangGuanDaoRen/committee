# POC-11.2：Windows 原生隔离安全加固与 POC-11.1 验收闭环

> 日期：2026-12-24
> 分支：`feat/poc-11-2-native-isolation-and-reconciliation-assurance`
> 起始基线（POC-11）：`e244265d294657e7c0104ecdc79edc00f459a784`
> POC-11.1 HEAD：`dc0243495171e87564c5e604a522f15c45533753`（领先 POC-11 七个提交）
>
> 最终验收：**`accepted_with_known_limitations`**
>
> Root `NOT ENROLLED`；治理 `NOT ACTIVATED`；`PRODUCTION IMPORT LOCKED`
> 真实 Vault 写入 `live_write_not_verified`
> Windows 原生隔离组件 12/12 判据 PASS（本机 10.0.19044.7943），但**未接入生产 Runtime**
> SQLite `sqlite_encryption_unavailable`
> Docker `DOCKER_INTEGRATION_NOT_RUN_OR_FAILED_OUT_OF_SCOPE`

## A. Git 信息

| 项 | 值 |
|---|---|
| 起始基线 SHA | `e244265d294657e7c0104ecdc79edc00f459a784` |
| POC-11.1 HEAD SHA | `dc0243495171e87564c5e604a522f15c45533753` |
| POC-11.2 分支 | `feat/poc-11-2-native-isolation-and-reconciliation-assurance` |
| POC-11.2 代码+测试+报告完成提交 | `b6201fa3fe6e956d99b2f66bc0e3672936ec2cbc` |
| 提交列表 | `2766770`（sandbox 加固）、`a7a7518`（work/auth/profile）、`b6201fa`（报告/ADR/文档）、后续回填提交在其后 |
| 最终分支 HEAD | 以 `git rev-parse HEAD` / 远程分支顶部为准（报告回填可能产生尾随 docs 提交） |
| 变更文件 | 代码与测试 24 个文件；文档与 ADR 20 个文件（完整列表见 `git diff --stat dc02434..HEAD`） |
| 未提交文件 | 无 |

## B. 安全审计结果

### B.1 句柄继承

- **修改前**：`CreateProcessW(..., TRUE, ...)` 没有 `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`。
  注释说「只继承三个 std 句柄」，实现没有白名单 → 父进程任何可继承句柄都会泄漏。
- **修改后**：std 句柄 `DuplicateHandle(..., TRUE, ...)` 后进入
  `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`；其他句柄一律不传。属性列表构建失败 → 拒绝启动。
- **实际测试**：父进程创建两个可继承事件（白名单 / 哨兵），子进程检查：
  `HANDLE_ALLOWED: OK (wait=0)`、`HANDLE_SENTINEL: NOT_INHERITED (err=5/6)`。
- **剩余限制**：只测事件句柄；未枚举所有句柄类型。

### B.2 环境变量

- **修改前**：`lpEnvironment = NULL`，继承父进程全部环境变量（API Key / Token 等）。
- **修改后**：显式 Unicode 环境块；固定系统变量 + TEMP/TMP/LOCALAPPDATA/APPDATA 重定向到工作区；
  PATH 只含 system32；`--env-allow` 白名单 + 敏感名拒绝。
- **实际测试**：`ENV_SYSTEMROOT: SET`、`ENV_FAKE_SECRET: UNSET`、`ENV_OPENAI_KEY: UNSET`、
  `ENV_AWS_SECRET: UNSET`、`ENV_ALLOWED_VAR: SET`、`ENV_USERPROFILE: UNSET`。
- **剩余限制**：AppContainer 仍可能从系统读取部分只读环境（如语言），未逐个枚举。

### B.3 命令行

- **修改前**：原始字符串拼接 `wcscat`，参数中的引号/元字符可改变命令行结构。
- **修改后**：逐参数按 MS C 运行时规则转义；`lpApplicationName` 明确；拒绝 Shell 解释器；
  参数数量 ≤ 256、单参数 ≤ 8192。
- **实际测试**：9 个参数（空格 / 引号 / Unicode / 空串 / 尾反斜杠 / 连续反斜杠 / `& | > < %PATH%` / tab）
  全部原样到达。
- **剩余限制**：只测本机 CreateProcess 解析；未覆盖所有 Windows 版本的 CRT 差异。

### B.4 ACL

- **修改前**：`_wsystem` 拼接 `icacls`，不保存原 DACL；失败可能留下永久授权。
- **修改后**：原生 `GetNamedSecurityInfoW` / `SetEntriesInAclW` / `SetNamedSecurityInfoW`；
  原 SDDL 保存并在所有退出路径（正常/失败/Ctrl+C）恢复；拒绝 UNC / reparse point /
  最终路径不一致的目录；`--grant-workspace` 必须配合 `--allow-root`。
- **实际测试**：授权前后 SDDL ACE 列表完全一致；**失败路径**（可执行文件不存在）也恢复。
- **剩余限制**：Windows 可能规范化 SDDL 控制标志（AI）；测试比较 ACE 列表。
  目录替换竞争窗口已缩小，但未做持续监视。

### B.5 Job Object

- **修改前**：`CREATE_SUSPENDED` + assign + resume 顺序正确，但 `ResumeThread` 返回值未检查，
  多条失败路径句柄泄漏。
- **修改后**：assign 失败 → 终止挂起进程；`ResumeThread` 失败同样终止；所有路径关闭句柄。
- **实际测试**：ActiveProcessLimit=4 时子进程启动数 3（含自身共 4）；
  128MB 分配 `DENIED (err=1455)`；退出后无残留子进程。
- **剩余限制**：未测 CPU 时间限制（本阶段未设置）。

### B.6 AppContainer / 网络 / 子进程 / 清理

- 零 capability（无 internetClient），默认网络拒绝；子进程继承容器令牌。
- **测试**：4 个合成敏感目录全部 DENIED；默认外连 timeout（主机对照 connect 成功）；
  子进程读同一敏感文件 DENIED；进程树清理 PASS。
- **剩余限制**：跨用户/跨机器未验证；AppContainer profile 为用户级产物（`--cleanup` 删除）。

### B.7 对账完整性

- **修改前**：缺少 `runStore` / `knowledgeStore` / `artifactLookup` 时静默 `continue`，
  仍可能 `ok: true`。
- **修改后**：`coverage`（complete/partial/unavailable）+ 每项检查状态；
  `ok` 要求无错误且覆盖完整；事件记录 coverage；事件写入失败返回 `recorded: false`。
- **实际测试**：XS11（缺 runStore）、XS12（artifactLookup 抛异常）、XS13（getRun 抛异常）、
  XS14（事件写入失败）、XS20（Integrity Auditor 缺依赖）全部按预期 fail-closed。
- **剩余限制**：覆盖度只覆盖 Work 域；其他域仍按各自模块报告。

### B.8 知识授权

- **发现并修复三个真实问题**：
  1. **多 Mandate 不合并**：评估器只返回第一条命中 Mandate → 一个主体多条来源授权时只能读一个。
     已改为收集全部命中（并集）。
  2. **`listVaults` 泄漏全部 Vault 名**：现在只返回被授权来源对应的 Vault。
  3. **`listProjects` / `getProject` / `searchProjectDocuments` 泄漏项目元数据并跨来源搜索**：
     现在按显式 sourceIds 过滤；服务层 `searchProjectDocuments` 要求 `allowedSourceIds`（缺失 = 无授权）。
- **保留**：空 `sourceIds` 不授权（POC-11.1）；跨委员会 Mandate 不参与知识授权。
- **实际测试**：MP20（并集）、MP21（Vault 列表）、MP22（项目过滤）、MP23（缓存不跨主体）。

### B.9 Graph

- 保留 POC-11.1 的 partial 规则；CLI/服务/UI 都显示 `completeness`。
- **实际测试**：GP18–GP20（截断/失败/210 文档场景）；演示第 6 步。
- **剩余限制**：无增量索引；无分页游标。

### B.10 Portable Profile

- 保留 POC-11.1 的大小/深度/重复 ID/原型污染/路径穿越防护。
- **新增**：`mandates` / `delegations` / `authorization` / `grants` / `roles` / `memberships` /
  `permissions` 一律 `PROFILE_FORBIDDEN_FIELD`；导入默认 read_only。
- **实际测试**：PF23（授权字段拒绝）、PF24（apply 只产出 sources/projects、无授权字段）。

### B.11 日志脱敏

- **实际测试**：LR1–LR4 — 来源状态 / Vault 列表 / 文档错误 / WorkPackage Manifest /
  Profile 导出都不含宿主绝对路径、正文或凭据字段。
- **注意**：这只证明「日志已脱敏」，**不**代表「数据库已加密」；SQLite 仍是明文
  （`sqlite_encryption_unavailable`）。

## C. CI 结果

> 分支推送后由 GitHub Actions 真实运行。以下链接来自
> `ChangGuanDaoRen/committee` 的 Actions 记录。

**Workflow Run（HEAD `a7a7518`）：**
https://github.com/ChangGuanDaoRen/committee/actions/runs/51487012485

| Workflow | Job | 结果 | 链接 |
|---|---|---|---|
| POC-11.2 non-docker CI | Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51487012485/job/159113242092 |
| POC-11.2 non-docker CI | Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51487012485/job/159113241578 |
| POC-11.2 non-docker CI | Docker scope notice | success（仅范围声明，不是 Docker 验证） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51487012485/job/159113241792 |
| 既有 Docker CI（`poc09-ci.yml`） | Linux Docker (real containers) | **failure**（Sandbox isolation verification） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51487012394/job/159113241622 |
| 既有 Docker CI（`poc09-ci.yml`） | Linux unit + integration | **failure**（DW9/DW10 既有错误码期望不一致） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51487012394/job/159113242398 |
| 既有 Docker CI（`poc09-ci.yml`） | Windows platform (DPAPI) | success（全量测试 + 平台测试 + 演示） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51487012394/job/159113241978 |

Windows Job 的实际步骤结果（全部 success）：

| 步骤 | 结果 |
|---|---|
| Install dependencies (`npm ci`) | success |
| Non-docker tests | success（1248 项） |
| Platform tests (real Windows DPAPI) | success |
| Install MinGW | success |
| Windows native sandbox tests (12 criteria) | success |
| Windows sandbox status (reads evidence) | success |
| Demos（poc10 / poc11 / poc11:1 / poc11:2） | success |
| Whitespace check (`git diff --check`) | success |

Linux Job 的实际步骤结果：`npm ci` / 非 Docker 测试 / `sandbox:windows:status`（`not_applicable`）/
四个演示 / `git diff --check` 全部 success。

Docker 状态：`DOCKER_INTEGRATION_NOT_RUN_OR_FAILED_OUT_OF_SCOPE`。
既有 Docker 安全检查的失败（DNS 未隔离 / 宿主敏感路径可见 / rootfs 无法确认）
**没有被修改或改写成通过**。

## D. 本机实测

| 项 | 读数 |
|---|---|
| 平台 | Windows 10 19044（`10.0.19044.7943`） |
| 编译器 | MinGW-w64 gcc 15.2.0（`x86_64-w64-mingw32`） |
| 证据 | `temp/sandbox-evidence/sandbox-evidence.json`（sourceHash + 双二进制 SHA-256） |
| 判据 | 12 PASS / 0 FAIL / 0 UNKNOWN |
| 命令 | `npm run sandbox:windows:test` → `npm run sandbox:windows:status` |
| 清理 | AppContainer profile 已 `--cleanup`；合成工作目录已删除 |

12 项结果：

| 判据 | 结果 | 证据 |
|---|---|---|
| 敏感文件读取拒绝 | PASS | 4 个合成 ssh/dpapi/browser/cloud 文件全部 DENIED |
| 未授权写入拒绝 | PASS | 写其他目录 DENIED |
| 授权工作区写入 | PASS | 写工作区 ALLOWED + 文件存在 |
| 默认网络拒绝 | PASS | 外连 timeout；主机对照 connect 成功 |
| 子进程隔离继承 | PASS | 子进程读敏感文件 DENIED |
| Job Object 资源限制 | PASS | 子进程 3（上限 3）；128MB DENIED(1455) |
| 注册表访问边界 | PASS | HKCU 值查询 DENIED |
| 进程树清理 | PASS | 子进程 PID 已消失 |
| 句柄继承白名单 | PASS | 白名单 OK / 哨兵 NOT_INHERITED |
| 环境变量隔离 | PASS | 秘密变量 UNSET / 允许变量 SET |
| ACL 恢复 | PASS | 授权前后 ACE 列表一致 |
| 命令行参数边界 | PASS | 9 个特殊参数原样到达 |

## E. 风险清单

### P0 — 阻断真实执行

| 风险 | 影响 | 状态 | 建议 |
|---|---|---|---|
| 沙箱启动器未接入 Runtime | 真实 Agent 执行仍不可用 | 设计如此（本阶段不接入） | POC-12 前单独评审接入方案 |
| Docker 路径安全失败未修复 | Docker Worker 不能用于真实执行 | 原样保留 | 不在本阶段范围；安装 Docker 后单独验证 |

### P1 — 重要安全或一致性风险

| 风险 | 影响 | 状态 | 建议 |
|---|---|---|---|
| 沙箱未做跨用户/跨机器验证 | 其他环境可能不成立 | UNKNOWN | 在目标机器逐台跑 `sandbox:windows:test` |
| 未做对抗性渗透测试 | 未知绕过路径 | UNKNOWN | 后续安排红队测试 |
| 证据 7 天过期 | 过期后状态降级 unknown | 已设计 | 定期重跑 |
| SQLite 明文 | 本地数据库可被同用户读取 | 已知限制 | 依赖 OS 账户隔离；未来评估加密 |
| 真实 Vault 写入未验证 | 不能声称写入可用 | `live_write_not_verified` | 用户显式运行 live-smoke |
| Root 未注册 / 治理未激活 | 无真实组织授权 | 用户决定 | `npm run root:enroll -- begin` |

### P2 — 非阻断功能与可维护性

| 风险 | 影响 | 状态 | 建议 |
|---|---|---|---|
| Graph 无增量/分页 | 大库性能 | 已知 | 后续优化 |
| 对账覆盖度只覆盖 Work 域 | 其他域各自报告 | 已知 | 后续统一 |
| Profile 只支持 sources/projects | 迁移能力有限 | 已知 | 按需扩展 |

## F. 最终验收判断

**`accepted_with_known_limitations`**

依据：

1. POC-11.1 的 7 个提交内容已复核；本轮修复了 4 类真实安全缺陷
   （句柄继承、环境变量、命令行、ACL）与 3 类真实一致性问题
   （对账静默跳过、多 Mandate 不合并、Vault/项目元数据泄漏）。
2. Windows 12 项隔离判据全部有真实测试证据（本机 build 10.0.19044.7943），
   不是硬编码布尔值；证据链会在源码/二进制/时间变化时失效。
3. 非 Docker 全量测试 1248 / 1248 pass / 0 fail / 0 skip（71 个非 Docker 测试文件）。
4. 没有降低测试标准、没有删除断言、没有把 UNKNOWN 改写成 PASS、没有把 Docker 失败写成成功。

为什么不是 `accepted`：

- 隔离组件未接入生产 Runtime（`external_runtime_execution_readiness` 仍为
  `os_isolation_unverified`）；
- 未做跨用户/跨机器/对抗性验证；
- Root 未注册、治理未激活、真实 Vault 写入未验证、SQLite 未加密；
- Docker 安全验证未通过且不在本阶段范围。

因此：**不具备真实 Agent 执行的生产安全条件**，但隔离组件本身已达到可复核的
`verified` 状态（组件级），POC-11.1 的遗留问题已闭环。
