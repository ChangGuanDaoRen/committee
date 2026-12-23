# POC-11：知识运营闭环、跨项目 Agent 工作流与 Windows 原生隔离预研

> 日期：2026-12-23
> 基线：`12530c1c01ea7387c0d1cc0761db6b845a21c0fd`（POC-10）
> 分支：`feat/poc-11-knowledge-operations-native-windows-isolation`
>
> Root：`NOT ENROLLED`；治理：`NOT ACTIVATED`；`PRODUCTION IMPORT LOCKED`
> Docker：`DOCKER_INTEGRATION_NOT_RUN`（本阶段完全排除）
> 真实 CLI 写入：`live_write_not_verified`（未对真实 Vault 执行）
> Windows 原生隔离：`partially_verified`（3 项实测，7 项未验证 → 不算 verified）
> `production_readiness = not_ready`

## 1. POC-10 CI 修复

非 Docker 失败的两处真实根因：

1. **跨平台路径语义**：`assertSafeDataDir` 把 Windows 前缀与 `path.resolve()` 结果比较，
   在 Linux 上毫无意义。抽出纯函数 `isForbiddenDataDir(dataDir, { platform })`
   （`path.win32` / `path.posix` 分开；`/var`、`/tmp` 特意不禁，否则 macOS tmpdir 被误伤）。
   测试拆成 RA1（当前平台根）/ RA2（win32 语义）/ RA2b（POSIX）/ RA2c（仅 Windows 实测）。
2. **测试环境没有 Key Provider**：`openDefaultKeyProvider` 在非 Windows 返回 locked provider。
   新增 `testKeyProvider` 准入（仅 test_only、必须声明 testOnly），
   非 Windows 的 `test_only` 使用显式 `testOnly` 内存 KEK（不落盘、不冒充系统保护）。
   生产在所有平台保持 fail-closed；备份加密算法与 HMAC 未变。

非 Docker 测试入口：`scripts/test-non-docker.mjs` 按路径排除 `tests/docker/**`
与 `tests/sandbox/docker-integration.test.mjs`；`npm test` 指向它，原全量保留为 `test:all`。
Docker 代码与既有 Docker workflow 未改动。

## 2. 真实 CLI 写入验证（未运行）

`npm run obsidian:live-smoke -- --source <id> --vault "<精确名称>" --folder 98-Agent-Drafts --confirm-write --acknowledge-test-note-remains`

- 逻辑模块 `src/knowledge/sources/obsidian-live-smoke.mjs`（可单测）+ 薄 CLI 包装
- 缺任一确认参数 → 拒绝且不写任何东西
- 只写 Draft 根；唯一文件名；已存在即拒；写后重读 + SHA-256 比对
- 失败不退化 fs、不重试；**无删除能力**（测试笔记留在 Vault，由用户清理）
- 15 项测试（LS1–LS15，合成 CLI）。**真实 Vault 未执行** → `live_write_not_verified`

## 3. Knowledge Operations（调度）

`obsidian-request-scheduler.mjs`：同 Vault 读并发 2、全局 6、同 Vault 写串行、
飞行中合并、3 秒 TTL 缓存、写后失效、AbortSignal、指标（无正文/无路径）。
`scheduled-adapter.mjs` 包装 Adapter：`readDocument` 不缓存（CAS 必须实时）。
`obsidian-batch.mjs`：项目上下文 / 文档元数据 / 链接解析（逐条校验、部分失败上报）。
20 项调度测试 + 9 项批量测试。

## 4. Knowledge Graph

节点 `sourceId::relativePath`；边 resolved/unresolved/ambiguous；别名解析；
`related()` 区分真实链接与派生关系（`derived_relationship`）；`graphHash` 稳定；
只从**当前主体可见来源**构建（统计不泄漏全库数量）。
17 项图谱测试（GP1–GP17）。

## 5. Portable Profile

导出白名单字段 + 递归禁用键检查；导入默认 dry-run；本机重新发现 Vault
（缺失/歧义 blocked）；默认降级只读；`--confirm-source` 必填；`--allow-write` 单独授权；
未知字段报错；`profileHash` 防篡改。15 项测试（PF1–PF15）。

## 6. Knowledge WorkPackage

独立 `work-package.db`（事件只追加 + 投影）；严格状态机；
不可变 Context Manifest（只存引用 + Hash）；关联 Run/Artifact/Proposal；
`submitForReview` 拒绝非终态 Run 与 `outcome_unknown`；`complete` 需产出；
纳入统一备份。16 项测试（WP1–WP16，含端到端闭环）。

## 7. 多主体隔离

`resourceScope.sourceIds/projectIds` + 委派不扩权 + 门禁强制。
15 项测试（MP1–MP15）：2 个合成委员会、2 个合成 Vault、5 个合成主体；
覆盖读取/写入/图谱/WorkPackage/撤销/过期/角色不赋权/项目不赋权/委派不扩权。

## 8. Windows 原生隔离（预研 + PoC）

MinGW-w64 gcc 15.2.0 编译 `sandbox-launcher.c`（AppContainer + Job Object），
本机实测：读敏感文件 DENIED(err=5)、未授权写 DENIED、授权工作区 ALLOWED、
网络 DENIED(10013)。仍有 7 项未验证 → `partially_verified`，不声称 verified；
readiness 新增第 12 维 `native_windows_sandbox_readiness`（阻塞）。

## 9. 测试读数

| 类别 | Tests | Pass | Fail | Skip |
|---|---:|---:|---:|---:|
| Non-Docker Regression | 1201 | 1201 | 0 | 0 |
| CLI Live-Smoke Harness（合成） | 15 | 15 | 0 | 0 |
| Knowledge Scheduler + Batch | 29 | 29 | 0 | 0 |
| Knowledge Graph | 17 | 17 | 0 | 0 |
| Portable Profile | 15 | 15 | 0 | 0 |
| WorkPackage | 16 | 16 | 0 | 0 |
| Multi-Principal | 15 | 15 | 0 | 0 |
| Windows Sandbox Status | 4 | 4 | 0 | 0 |
| Server / UI | 52 | 52 | 0 | 0 |
| Security（既有） | 72 | 72 | 0 | 0 |

真实 Vault Live Smoke：**Not Run**（需用户授权，不计入成功）。
Docker 专属测试：不执行、不计入。

## 10. 复现

```bash
npm run test:non-docker
npm run poc11
npm run sandbox:windows:status
npm run knowledge:graph -- overview
```
