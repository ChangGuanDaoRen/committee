# POC-11.1：知识运营闭环稳定性、安全审计与端到端加固

> 日期：2026-12-23
> 基线：`e244265d294657e7c0104ecdc79edc00f459a784`（POC-11）
> 分支：`feat/poc-11-1-stability-security-acceptance`
>
> Root `NOT ENROLLED`；治理 `NOT ACTIVATED`；`PRODUCTION IMPORT LOCKED`
> 真实 CLI 写入 `live_write_not_verified`（未运行）
> Windows 原生隔离 `partially_verified`（7 项实测 / 1 项未验证）
> SQLite `sqlite_encryption_unavailable`
> Docker `DOCKER_INTEGRATION_NOT_RUN_OR_FAILED_OUT_OF_SCOPE`

## 1. CI 修复

`.github/workflows/poc11-non-docker.yml` 的 Windows 与 Linux 两个 Job 之前缺 `npm ci`，
加载 `@simplewebauthn/server` 时报 `ERR_MODULE_NOT_FOUND`。已补 `setup-node cache: npm`
+ `npm ci`，并加入 Windows DPAPI 平台测试、`sandbox:windows:status`、`poc10/poc11/poc11:1` 演示。
原有 Docker workflow 未改；Docker 失败保持 out of scope。

## 2. 权限安全审计（最重要的修复）

**发现的越权路径**：POC-11 的 `resourceScope.sourceIds` 语义是「空 = 不限」。
一个为别的目的签发、恰好带知识 action 的历史 Mandate（没有 sourceIds）会被知识工具继承为
「可读所有已注册 Vault」。

**修复**（Knowledge Policy Gate）：
- 对 `knowledge.source.read` / `document.read` / `document.create` / `document.append` /
  `change.propose` / `change.apply` / `audit.read`：必须命中**至少一条**显式非空 `sourceIds`
  的 Mandate，且覆盖请求来源；空 `sourceIds` **不算授权**。
- `projectIds` 不能替代 `sourceIds`。
- `knowledgeSources.listSources` 只列出被显式授权的来源；无任何来源授权时直接拒绝。
- `workPackages.create` 要求 `allowedSourceIds` 每项都被 Mandate 的显式来源覆盖。
- 图谱只从「通过上述强制校验」的来源构建。
- 新增测试 MP16（旧 Mandate 无 sourceIds 被拒于所有知识入口，含图谱与 listSources）、
  MP17（listSources 过滤）、MP18（工单来源覆盖）、MP19（projectIds 不替代 sourceIds）。

未发现越权路径：缓存（门禁在进服务前执行）、委派（子集校验含 sourceIds/projectIds）、
角色（不赋权）、项目（不赋权）。

## 3. WorkPackage 跨 Store 一致性

- 新增 `work-reconciliation.mjs`：只读扫描 + `reconcile()` 只记录事件
  （`WorkReconciliationObserved`），**不自动改工单状态**。
- 发现项分类：`run_reference_missing`、`artifact_reference_missing`、
  `proposal_reference_missing`、`context_manifest_missing`、`run_still_active`、
  `run_outcome_unknown`、`ready_for_review`、`completed_with_active_run`、`missing_output`。
- 完整性审计新增 `work` 域（auditWork）：清单缺失、Run 链接缺失、Run 未终态/outcome_unknown
  而工单已在 review/completed、提案链接缺失。
- 10 项跨 Store 故障注入测试（XS1–XS10）。

## 4. Graph 完整性

- `overview().completeness = { complete, truncatedSources, failedSources, failedDocuments, note }`。
- 超过每来源 200 节点上限、来源读取失败、文档读取失败都会把图谱标为 **partial**，
  不再把截断结果当成完整图谱。
- 测试 GP18–GP20（含 210 文档的真实截断场景）。
- `knowledge:graph` CLI 同样输出 `completeness`（对象按 JSON 打印，不再显示 `[object Object]`）。

## 5. Portable Profile 恶意输入防护

`validateProfile(profile, { rawSize })`：256KB 上限、深度 ≤ 8、来源/项目 ≤ 200、
relatedSources/documentPatterns ≤ 50、字符串 ≤ 512、无控制字符、sourceId/projectId 不重复、
capabilities 仅允许已知布尔键、documentPatterns 禁止绝对路径/`..`/反斜杠；
递归拒绝 `__proto__` / `constructor` / `prototype`。
导入脚本：先大小检查、原子写入（tmp+rename）、旧配置备份、失败回滚。

## 6. Windows 原生隔离（逐项判据）

| 判据 | 结果 |
|---|---|
| 读取合成敏感文件（ssh/dpapi/browser/cloud） | PASS（全部 DENIED） |
| 未授权写入 → DENIED；授权工作区 → ALLOWED | PASS |
| 默认网络 | PASS（WSAEACCES 10013） |
| 子进程继承隔离（子进程读同一敏感文件） | PASS（DENIED） |
| Job Object 内存限制（分配 128MB） | PASS（ERROR_COMMITMENT_LIMIT 1455） |
| 注册表值读取（HKCU） | PASS（键可打开，值查询被拒） |
| 进程树清理（KILL_ON_JOB_CLOSE） | PASS（无残留 ping） |
| 句柄继承清单 | UNKNOWN（未验证） |

readiness 仍为 `partially_verified`（1 项未验证），`native_windows_sandbox_readiness` 仍是阻塞维度。

## 7. 测试读数

| 类别 | Tests | Pass | Fail | Skip |
|---|---:|---:|---:|---:|
| Non-Docker Regression | 1225 | 1225 | 0 | 0 |
| Cross-Store Recovery（XS1–XS10） | 10 | 10 | 0 | 0 |
| Multi-Principal（MP1–MP19） | 19 | 19 | 0 | 0 |
| Windows Sandbox Status | 4 | 4 | 0 | 0 |

（子集关系：XS/MP/WS 已包含在 Non-Docker Regression 内。）

真实 Vault Live Smoke：**Not Run**。Docker：Out of Scope。
