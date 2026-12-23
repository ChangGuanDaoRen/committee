# Windows 原生沙箱威胁模型（POC-11）

> 最后核实：2026-12-23

## 1. 资产

宿主用户配置文件、凭据（DPAPI KEK、浏览器）、其他项目目录、网络、进程表。

## 2. 威胁与当前状态

| 威胁 | 防护 | 状态 |
|---|---|---|
| 读用户目录敏感文件 | AppContainer 低完整性 + 无授权 ACE | **已实测 DENIED** |
| 写工作区以外的文件 | 默认拒绝；只对工作区显式授权 | **已实测**（未授权 DENIED，授权后 ALLOWED） |
| 联网 | 零 capability → 无 `internetClient` 等 | **已实测 DENIED (10013)** |
| 启动子进程逃逸 | 继承 AppContainer token（需实测） | **未验证** |
| 资源耗尽 | Job Object（PID/内存） | **未验证** |
| 读注册表 / DPAPI 密钥 | 依赖 AppContainer 默认拒绝 | **未验证** |
| 句柄泄漏 | 只传 std 句柄（未实测全量句柄审计） | **未验证** |
| 退出残留进程 | `KILL_ON_JOB_CLOSE` | **未验证** |

## 3. 明确不做

- 不自动安装 SDK / 编译器 / 系统功能
- 不修改 Defender / Firewall / UAC
- 不使用 `Experimental_CreateProcessInSandbox`
- 不要求管理员权限
- 不在未验证前把它当作生产隔离

## 4. 结论

AppContainer 路线在本机**可行且已部分实测**，但**仍未达到 verified**。
因此系统继续把「经过验证的 OS 级隔离」视为不满足 → 不开放真实执行能力。
