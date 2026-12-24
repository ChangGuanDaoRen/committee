# 架构：Windows 原生执行隔离（POC-11.2 加固）

> 最后核实：2026-12-24
> 本机：Windows 10 19044（10.0.19044.7943）、无 Docker、MinGW-w64 gcc 15.2.0（x86_64-w64-mingw32）
> 结论：**12 项隔离判据全部有真实测试证据（本机 build 10.0.19044.7943）；仍未接入生产 Runtime**

## 1. 边界

`native_windows_sandbox_readiness = verified` 只表示**隔离组件**在**本机**通过 12 项真实测试。
它**不**表示：

- 已接入生产 Runtime（未接入，`external_runtime_execution_readiness` 仍为 `os_isolation_unverified`）；
- 已做对抗性渗透测试；
- 跨用户 / 跨机器 / 跨 Windows 版本成立；
- 可以开放真实 Shell / MCP / 网络工具。

## 2. 实现（POC-11.2 重写）

源文件：

- `src/runtime/sandbox/windows/native-launcher/sandbox-launcher.c` — 启动器
- `src/runtime/sandbox/windows/native-launcher/isolation-probe.c` — 隔离探针
- `src/runtime/sandbox/windows/native-launcher/isolation-test-parent.c` — 句柄/环境测试父进程
- `src/runtime/sandbox/windows/sandbox-evidence.mjs` — 证据链校验
- `src/runtime/sandbox/windows/windows-sandbox-status.mjs` — 状态聚合
- `scripts/sandbox-windows-test.mjs` — 真实测试执行器

### 2.1 句柄继承

- `CreateProcessW` 使用 `bInheritHandles = TRUE`，但**必须**同时提供
  `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`。
- 只复制标准输入/输出/错误三个句柄（`DuplicateHandle(..., TRUE, ...)`），
  它们进入白名单；其他句柄（包括父进程的可继承句柄）一律不传给子进程。
- `--test-handle <decimal>` 仅供测试：显式把一个测试句柄加入白名单。
- 如果 `InitializeProcThreadAttributeList` / `UpdateProcThreadAttribute(HANDLE_LIST)`
  失败 → 直接拒绝启动（fail-closed），不退回宽松继承。

### 2.2 环境变量

- `lpEnvironment` 不再为 `NULL`；显式构建 Unicode 环境块。
- 固定允许：`SystemRoot` / `SystemDrive` / `windir` / `NUMBER_OF_PROCESSORS` /
  `PROCESSOR_ARCHITECTURE` / `OS` / `PATHEXT`。
- `TEMP` / `TMP` / `LOCALAPPDATA` / `APPDATA` 全部重定向到工作区子目录
  （`LOCALAPPDATA` 是 AppContainer 创建进程的必需项；指向工作区避免暴露真实配置目录）。
- `PATH` 只含 `%SystemRoot%\system32;%SystemRoot%`，不继承用户 PATH。
- `--env-allow NAME` 只允许显式列出的变量，且变量名不得匹配敏感模式
  （TOKEN / SECRET / PASSWORD / COOKIE / CREDENTIAL / APIKEY / AUTH / SESSION /
  PROXY / OPENAI / ANTHROPIC / AWS_ / AZURE_ / GITHUB_ / GITLAB_ / CLOUDFLARE /
  SMTP / SSH_ / DPAPI / KEY）。
- 环境块按名称排序、双 NUL 终止。

### 2.3 命令行

- `lpApplicationName` 明确指定（必须是绝对路径）。
- 每个参数按 Microsoft C 运行时规则独立转义：空格/制表符/引号包裹，
  引号前反斜杠加倍并转义，尾部反斜杠加倍，空参数保留为空引号。
- 不调用 `cmd.exe` / PowerShell / 任何 Shell 解析参数。
- 拒绝启动 Shell 解释器（`cmd.exe` / `powershell.exe` / `pwsh.exe` / `wscript.exe` /
  `cscript.exe` / `mshta.exe` / `rundll32.exe` / `regsvr32.exe`）。
- 参数数量上限 256，单参数长度上限 8192，路径必须是绝对路径。

### 2.4 ACL 授权与恢复

- 不再使用 `_wsystem` / `icacls`。
- `GetNamedSecurityInfoW` 读取 DACL → `SetEntriesInAclW` 添加 AppContainer SID 的
  `FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE`（容器/对象继承）
  → `SetNamedSecurityInfoW` 应用。
- 原始安全描述符序列化为 SDDL 保存；退出时用
  `ConvertStringSecurityDescriptorToSecurityDescriptorW` + `SetFileSecurityW` 恢复，
  保证 ACE 列表与控制标志可逐项比对。
- 路径校验：必须绝对路径、非 UNC、非 reparse point（符号链接 / junction）、
  必须是目录、最终路径（`GetFinalPathNameByHandleW` + `GetLongPathNameW`）与请求路径一致。
- `--grant-workspace` **必须**配合 `--allow-root`，工作区必须在允许根内。
- 所有退出路径（正常/失败/Ctrl+C）都执行恢复。

### 2.5 Job Object 生命周期

- `CreateProcessW` 用 `CREATE_SUSPENDED`。
- `AssignProcessToJobObject` 成功后才 `ResumeThread`；`ResumeThread` 失败也终止挂起进程。
- `KILL_ON_JOB_CLOSE` + `ActiveProcessLimit` + `ProcessMemoryLimit` 在创建进程前设置。
- 失败路径关闭句柄、恢复 ACL、释放 SID。

## 3. 12 项判据与证据

证据文件：`temp/sandbox-evidence/sandbox-evidence.json`（`temp/` 已被 `.gitignore` 忽略）。
生成命令：`npm run sandbox:windows:test`。每条证据包含：

- `platform` / `build` / `generatedAt`
- `sourceHash`（launcher + probe 源码）
- `launcherSha256` / `probeSha256`
- 每项 `result`（pass/fail/unknown）、`detail`、`errorCode`

| 判据 | 结果 | 证据 | 限制 |
|---|---|---|---|
| 敏感文件读取拒绝 | PASS | 4 个合成 ssh/dpapi/browser/cloud 文件全部 DENIED | 合成目录，不含真实凭据 |
| 未授权写入拒绝 | PASS | 授权工作区后写其他目录 DENIED | — |
| 授权工作区写入 | PASS | 写工作区 ALLOWED 且文件存在 | 仅本机用户 |
| 默认网络拒绝 | PASS | 沙箱外连 1.1.1.1:443 timeout；主机对照 connect 成功 | 依赖主机网络可用性 |
| 子进程隔离继承 | PASS | 子进程读同一敏感文件 DENIED | — |
| Job Object 资源限制 | PASS | 子进程启动数 3（上限 3），128MB 分配 DENIED(1455) | — |
| 注册表访问边界 | PASS | HKCU 键可打开，值查询 DENIED | — |
| 进程树清理 | PASS | 退出后子进程 PID 不存在 | — |
| 句柄继承白名单 | PASS | 白名单句柄 OK，哨兵句柄 NOT_INHERITED(err=5/6) | 只测事件句柄 |
| 环境变量隔离 | PASS | SystemRoot SET；秘密变量 UNSET；允许变量 SET；USERPROFILE UNSET | — |
| ACL 恢复 | PASS | 授权前后 ACE 列表一致（控制标志可能被 Windows 规范化） | — |
| 命令行参数边界 | PASS | 9 个特殊参数原样到达（含空格/引号/Unicode/空串/反斜杠/元字符） | — |

## 4. 证据链规则（不再硬编码 PASS）

`windows-sandbox-status.mjs` 不包含任何 `true` 判据：

- 没有证据 → 全部 `unknown`，`readiness = not_verified`
- 证据过期（默认 7 天）→ 全部 `unknown`
- 源码 hash 不匹配 → 全部 `unknown`（改代码后旧 PASS 立即失效）
- 二进制缺失或 hash 不匹配 → 全部 `unknown`
- 非 Windows → `not_applicable`，不显示 Windows 验证通过
- 只有 12 项全部 `pass` 且证据有效 → `verified`

## 5. 已知限制

- 未接入 `windows-sandbox-provider` / Runtime registry。
- 未做跨用户、跨机器、跨 Windows 版本验证。
- 未做对抗性渗透测试（只做隔离判据测试）。
- AppContainer profile 是用户级产物；`--cleanup` 删除。
- 网络只验证「默认拒绝」，未实现受控网络代理。
- 真实 Vault 写入与本启动器无关，仍为 `live_write_not_verified`。
