# 架构：Windows 原生执行隔离（POC-11 预研）

> 最后核实：2026-12-23
> 本机：Windows 10 19044（10.0.19044.7943）、无 Docker、MinGW-w64 gcc 15.2.0（target x86_64-w64-mingw32）
> 结论：**`native_windows_sandbox_readiness = partially_verified`（仍不可声称已验证）**

## 1. 为什么研究 Windows 原生隔离

POC-09 的 Worker 容器化依赖 Docker；本机没有 Docker，且本阶段明确排除 Docker。
因此「能否在没有 Docker 的情况下拿到可验证的 OS 级隔离」成为一个必须回答的问题。

## 2. 官方资料与结论

| 资料 | 结论 |
|---|---|
| [AppContainer Isolation](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation) | **核心边界**：低完整性 + 能力白名单；文件系统与网络默认拒绝 |
| [Restricted Tokens](https://learn.microsoft.com/en-us/windows/win32/SecAuthZ/restricted-tokens) | 可作额外限制，但单独不能提供 AppContainer 的能力模型 |
| [CreateProcessInSandbox](https://learn.microsoft.com/en-us/windows/win32/secAuthz/createprocessinsandbox) | `Experimental_CreateProcessInSandbox` 标记为 **experimental** → **不进入默认生产路径** |

选型：**AppContainer + 最小文件授权 + 默认无网络 capability + Job Object 资源限制**。
Job Object 只负责资源与进程树生命周期，**不能替代**文件系统与网络隔离。

## 3. 本机能条件（实测）

| 项 | 读数 |
|---|---|
| 平台 | win32，build 10.0.19044.7943 |
| 需要管理员 | 否（AppContainer profile 由当前用户创建） |
| 编译器 | gcc 15.2.0（MinGW-w64，`-municode`） |
| 头文件 | `<userenv.h>` / `<securityappcontainer.h>` 可用（已探测） |
| 是否需要安装 | 否（未安装任何东西，未改系统安全配置） |

## 4. PoC 实现

`src/runtime/sandbox/windows/native-launcher/sandbox-launcher.c`：

- `CreateAppContainerProfile`（已存在则 `DeriveAppContainerSidFromAppContainerName`）
- `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` + **零 capability**（默认无网络）
- `EXTENDED_STARTUPINFO_PRESENT` + `CREATE_SUSPENDED`
- Job Object：`KILL_ON_JOB_CLOSE`、ActiveProcessLimit=4、ProcessMemoryLimit=64MB
- `--grant-workspace <dir>`：把工作区按最小 ACE 授予容器 SID（`icacls ... (OI)(CI)M`）
- `--cleanup`：删除 AppContainer profile（PoC 后清理用户级产物）

## 5. 实测结果（本机，已验证）

独立探针（编译为原生 exe，在沙箱内运行）的读数：

| 判据 | 结果 | 证据 |
|---|---|---|
| 读取用户目录敏感文件 | **DENIED** | `READ_SENSITIVE: DENIED (err=5)`（`%USERPROFILE%\ntuser.dat`） |
| 写入未授权目录 | **DENIED** | `WRITE_WORKSPACE: DENIED (err=5)` |
| 显式授予工作区后写入 | **ALLOWED** | `WRITE_WORKSPACE: ALLOWED`，文件确实落在 workspace |
| 默认网络连接 | **DENIED** | `NET_CONNECT: DENIED (err=10013)` |

清理：`--cleanup` 已执行，`%LOCALAPPDATA%\Packages` 下无残留容器目录。

## 6. 仍未验证的判据（因此不能标记 verified）

- 子进程是否继承隔离（需要真实逃逸探针）
- Job Object 的 CPU / 内存 / PID 限制是否真正生效
- 注册表、DPAPI 密钥文件、浏览器资料是否被拒
- 句柄继承清单（只允许三个 std 句柄）
- 进程退出时进程树清理

## 7. Readiness

```
native_windows_sandbox_readiness = partially_verified
```

**只要还有 unknown 判据，就不得标记 verified。**
外部执行维度继续 `os_isolation_unverified`，生产 Runtime 继续 fail-closed：
不开放真实 Shell / MCP / 网络工具 / 任意文件系统执行。

## 8. 限制

- 原型未做成正式 `windows-sandbox-provider`（未接入 sandbox registry）。
- 未做网络 capability 白名单、未做文件系统最小授权自动化。
- 未验证跨用户、跨机行为。
