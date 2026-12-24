# POC-11.2 安全审计报告

> 最后核实：2026-12-24
> 范围：Windows AppContainer 启动器、WorkPackage 对账、知识授权、Graph、Profile、日志脱敏

## 1. 发现并修复的真实缺陷

| # | 缺陷 | 严重性 | 位置 | 修复 | 测试 |
|---|---|---|---|---|---|
| 1 | `CreateProcessW` 无句柄白名单，父进程可继承句柄泄漏 | 高 | `sandbox-launcher.c` | `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` + std 句柄复制 | 哨兵句柄测试 |
| 2 | `lpEnvironment=NULL` 继承全部父环境（含密钥） | 高 | `sandbox-launcher.c` | 显式 env allowlist + LOCALAPPDATA 重定向 | 秘密变量 UNSET |
| 3 | 命令行原始拼接可注入参数 | 中 | `sandbox-launcher.c` | argv 级转义 + 拒绝 Shell | 9 类特殊参数 |
| 4 | `icacls` 经 Shell 授权且不恢复 DACL | 高 | `sandbox-launcher.c` | 原生 ACL + SDDL 保存/恢复 + 路径校验 | 授权前后 ACE 一致 |
| 5 | 对账缺依赖时静默跳过仍报 `ok:true` | 高 | `work-reconciliation.mjs` | coverage + fail-closed | XS11–XS14、XS20 |
| 6 | 多 Mandate 只取第一条，来源授权不合并 | 中 | `policy-evaluator.mjs` | 收集全部命中 | MP20 |
| 7 | `listVaults` 泄漏所有 Vault 名 | 中 | `index.mjs` | 按显式来源过滤 | MP21 |
| 8 | `listProjects` / `searchProjectDocuments` 泄漏项目与跨来源搜索 | 高 | `index.mjs`、`knowledge-source-service.mjs` | 按显式来源过滤；服务层要求 allowedSourceIds | MP22 |
| 9 | 状态模块硬编码 PASS 布尔值 | 中 | `windows-sandbox-status.mjs` | 证据文件 + hash/时效校验 | WS1–WS6 |
| 10 | Profile 可携带授权字段（潜在） | 中 | `portable-profile.mjs` | 禁止 mandates/delegations 等 | PF23–PF24 |

## 2. 未发现越权的入口（复核结论）

- `knowledgeSources.*` 全部经过 `authorizeKnowledgeSource`；`listSources` 额外过滤。
- `knowledgeGraph.*` 只从显式授权来源构建。
- `workPackages.*` 经过 workGate + allowedSourceIds 校验。
- 委派子集校验包含 `sourceIds` / `projectIds`（`mandate-invariants.mjs`）。
- 缓存不跨主体：门禁在服务前执行；MP23 验证 alice 读过后 bob 仍被拒。
- 角色 / 项目归属不产生权限（MP13 / MP4）。

## 3. 不属于本报告结论的内容

- 数据库加密：仍为 `sqlite_encryption_unavailable`（明文）。
- 真实 Vault 写入：`live_write_not_verified`。
- Docker 隔离：`DOCKER_INTEGRATION_NOT_RUN_OR_FAILED_OUT_OF_SCOPE`。
- 生产就绪：`production_readiness = not_ready`。
