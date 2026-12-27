# POC-13.2：完整性审计 fail-closed 收尾报告

## 1. 分支与提交
- 起点：`60bc4c28d2e956c3546b1c9b10ac7a378a4a0206`（POC-13.1 最终 HEAD）
- 分支：`feat/poc-13-2-integrity-fail-closed-closure`
- 最终 HEAD：待填（代码完成 `be782e9` 之后的新提交，详见 git log）
- 范围：仅修复 POC-13.1 引入或回退的审计可靠性问题；不新增业务功能、不进入 POC-14、不开启多 Agent 并行、生产锁定不变。

## 2. 修复项与依据
1. **P0-1 日期与动作 fail-closed**：`C:\committee\src\governance\organization-integrity.mjs` `hasActiveReviewMandate` 要求 `valid_from`/`expires_at` 存在且 `Date.parse` 有限；解析失败、缺失、`validFrom > nowMs`、`expiresAt <= nowMs`、`actions_json` 解析失败/非数组/缺 `knowledge.work.review` 一律 false；同步收紧 `C:\committee\src\domain\mandate-invariants.mjs` `assertMandateChainValid`，使审计与 `complete()` 判定一致（HMR 9 项）。
2. **P0-2 Work Store 与恢复审计 fail-closed**：`auditOrganizationRelations`、`runIntegrityAudit`、`auditWork`、`organizationModel.integrity` 在 Work Store 缺失/不可读/非数组/Review 或 Evidence 读取失败时均输出 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE` 且 `ok=false`；`C:\committee\src\backup\restore-applier.mjs` 未传 `auditIntegrity` 时写 `auditSkipped=true` / `auditStatus='unknown'`，审计未明确 `ok===true` 时阻止进入正式使用；`C:\committee\src\index.mjs` 新增生产恢复审计钩子 `__internal.createRestoreApplier`，接入全部 Store 并前置校验 `workStore`（IFC1、IFC5、IFC6）。
3. **P1-3 恢复 POC-13 组织覆盖**：共享模块补回 Membership→Principal/Committee、RoleAssignment→Membership/RoleDefinition 及同委员会、RoleDefinition.semantic_key 委员会内唯一（历史 null 不参与冲突）、Ballot→Vote/Membership；`auditOrg`/`auditGovernance` 委托共享模块，单一口径（IFC3）。
4. **P1-4 输入与范围 fail-closed**：Snapshot 集合非数组或空集合输出 `ORG_AUDIT_DEPENDENCY_UNAVAILABLE`；范围孤儿输出 `*_UNRESOLVED_SCOPE` 且不泄露范围外委员会 ID/详情（IFC2、IFC4）。
5. 修订 `C:\committee\docs\poc\poc-13-1-authorization-and-integrity-closure.md` 中“5 个逻辑提交”的表述为 7 个提交（5 个逻辑 + 2 个读数修订），并修正 `organization-integrity.mjs` 顶部注释；新增 ADR-164、同步 ADR-162/架构/安全/运行手册/README/ROADMAP；POC-13 Demo 增加日期损坏、Work Store 缺失、重复 Chair 语义键与重建恢复读数。

## 3. 验收读数
- `npm run test:non-docker`：待填
- POC-13 专项与 POC-13.2 新增：待填
- Demo poc10–poc13（15 个）：待填
- `npm run audit:legacy`：待填
- `npm run security:posture`：待填
- Non-Docker CI：待填
- Docker CI 既有真实失败：待填

## 4. 保留与边界
- 保留 POC-13.1 读写分离（6 个新写动作 / `poc-13-action-catalog-v4` / OA1–OA3）、events SHA-256 与正整数约束、amendAgenda 最新冻结版本限制、RV7/EV13、Org Store 单流、Chair≠Authority、层级不隐式继承、Resolution 不自动签发 Mandate、Independent Review 独立性。
- 生产锁定：`ROOT NOT ENROLLED`、`NO FORMAL GOVERNANCE RULE ACTIVATED`、`PRODUCTION IMPORT LOCKED`、`sqlite_encryption_unavailable`、`production_readiness=not_ready`。
- Docker/WSL 本机未安装；既有 Docker 真实失败原样保留；真实模型商业 API/真实 Vault 写入/跨用户验证未做；制度性问题保留待批准。
- 结论：POC-13.2 收尾后待用户验收，不进入 POC-14。
