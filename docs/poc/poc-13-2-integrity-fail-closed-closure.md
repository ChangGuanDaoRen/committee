# POC-13.2：完整性审计 fail-closed 收尾报告

## 1. 分支与提交
- 起点：`60bc4c28d2e956c3546b1c9b10ac7a378a4a0206`（POC-13.1 最终 HEAD）
- 分支：`feat/poc-13-2-integrity-fail-closed-closure`（已推送，本地=远程）
- 代码完成 HEAD：`4b198a46dc38be38264ed38cd9e338e2ce61a963`（CI 在此 HEAD 运行）
- 相对基线的 3 个逻辑提交：
  1. `43e18ca` fix(poc-13-2): fail-closed date and work store integrity checks
  2. `7621806` test(poc-13-2): cover fail-closed authority, dependencies and scope orphans
  3. `4b198a4` docs(poc-13-2): sync ADR-164, architecture, runbook, demo and report
- 最终 HEAD：`1527f78a1b3bbfd58e4a03a3bef03602e1903739`（仅追加本报告读数，无代码变更；4. `1527f78` docs(poc-13-2): record test and CI readings）
- 范围：仅修复 POC-13.1 引入或回退的审计可靠性问题；不新增业务功能、不进入 POC-14、不开启多 Agent 并行、生产锁定不变。

## 2. 修复项与依据
1. **P0-1 日期与动作 fail-closed**：`C:\committee\src\governance\organization-integrity.mjs` `hasActiveReviewMandate` 要求 `valid_from`/`expires_at` 存在且 `Date.parse` 有限；解析失败、缺失、`validFrom > nowMs`、`expiresAt <= nowMs`、`actions_json` 解析失败/非数组/缺 `knowledge.work.review` 一律 false；同步收紧 `C:\committee\src\domain\mandate-invariants.mjs` `assertMandateChainValid`，使审计与 `complete()` 判定一致（HMR 9 项）。
2. **P0-2 Work Store 与恢复审计 fail-closed**：`auditOrganizationRelations`、`runIntegrityAudit`、`auditWork`、`organizationModel.integrity` 在 Work Store 缺失/不可读/非数组/Review 或 Evidence 读取失败时均输出 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE` 且 `ok=false`；`C:\committee\src\backup\restore-applier.mjs` 未传 `auditIntegrity` 时写 `auditSkipped=true` / `auditStatus='unknown'`，审计未明确 `ok===true` 时阻止进入正式使用；`C:\committee\src\index.mjs` 新增生产恢复审计钩子 `__internal.createRestoreApplier`，接入全部 Store 并前置校验 `workStore`（IFC1、IFC5、IFC6）。
3. **P1-3 恢复 POC-13 组织覆盖**：共享模块补回 Membership→Principal/Committee、RoleAssignment→Membership/RoleDefinition 及同委员会、RoleDefinition.semantic_key 委员会内唯一（历史 null 不参与冲突）、Ballot→Vote/Membership；`auditOrg`/`auditGovernance` 委托共享模块，单一口径（IFC3）。
4. **P1-4 输入与范围 fail-closed**：Snapshot 集合非数组或空集合输出 `ORG_AUDIT_DEPENDENCY_UNAVAILABLE`；范围孤儿输出 `*_UNRESOLVED_SCOPE` 且不泄露范围外委员会 ID/详情（IFC2、IFC4）。
5. 修订 `C:\committee\docs\poc\poc-13-1-authorization-and-integrity-closure.md` 中“5 个逻辑提交”的表述为 7 个提交（5 个逻辑 + 2 个读数修订），并修正 `organization-integrity.mjs` 顶部注释；新增 ADR-164、同步 ADR-162/架构/安全/运行手册/README/ROADMAP；POC-13 Demo 增加日期损坏、Work Store 缺失、重复 Chair 语义键与重建恢复读数。

## 3. 验收读数
- `npm run test:non-docker`（`node scripts/test-non-docker.mjs`，`--test-concurrency=1`）：**1546 tests / 1540 pass / 0 fail / 6 skipped**（基线 1531 / 1525 pass / 0 fail / 6 skipped；新增 15 项：HMR 9、IFC 6，未新增 skip、未放宽断言）。
- POC-13 专项与 POC-13.2 新增：OM1–OM16 16/16；OA1–OA3 3/3；OIC1–OIC5 5/5；IFC1–IFC6 6/6；HMR 9/9；PM1–PM4 4/4；RV7、EV13；回归 `tests/backup/`、`tests/governance/`、`tests/authorization/` 156/156。
- Demo poc10–poc13（15 个）：退出码全部 0；POC-13 Demo 第 17 步日期损坏 Mandate 检出 `WORKPACKAGE_REVIEW_MANDATE_INVALID`，第 18 步 Work Store 缺失报 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE`，第 19 步重复 Chair 语义键检出 `ORG_ROLE_SEMANTIC_KEY_DUPLICATE`，第 20 步重建恢复 `ok=true`。
- `npm run audit:legacy`：ok=true, findings=[]。
- `npm run security:posture`：`security_ready_for_review`；锁定状态保持 ROOT NOT ENROLLED / NO FORMAL GOVERNANCE RULE ACTIVATED / PRODUCTION IMPORT LOCKED / sqlite_encryption_unavailable；`production_readiness=not_ready`。
- Non-Docker CI：https://github.com/ChangGuanDaoRen/committee/actions/runs/52046474621 （手动触发；Windows non-docker `160927167174` success，含原生沙箱 12 判据与 AppContainer 实测；Linux non-docker `160927166972` success；Docker scope notice `160927167184` success）。push 触发同 HEAD run `52046467938` 同样执行。
- Docker CI（poc09-ci.yml）：https://github.com/ChangGuanDaoRen/committee/actions/runs/52046467956 — Windows platform (DPAPI) `160927140278` success；Linux unit + integration `160927140147` failure（Sub-suites，既有 DW9/DW10 错误映射）；Linux Docker real containers `160927140314` failure（Sandbox isolation verification，既有 DNS 未隔离 / `/proc/1/root/etc/shadow` 可见 / rootfs UNKNOWN）。上述真实失败原样保留，未跳过、未修绿、未放宽断言。

## 4. 保留与边界
- 保留 POC-13.1 读写分离（6 个新写动作 / `poc-13-action-catalog-v4` / OA1–OA3）、events SHA-256 与正整数约束、amendAgenda 最新冻结版本限制、RV7/EV13、Org Store 单流、Chair≠Authority、层级不隐式继承、Resolution 不自动签发 Mandate、Independent Review 独立性。
- 生产锁定：`ROOT NOT ENROLLED`、`NO FORMAL GOVERNANCE RULE ACTIVATED`、`PRODUCTION IMPORT LOCKED`、`sqlite_encryption_unavailable`、`production_readiness=not_ready`。
- Docker/WSL 本机未安装；既有 Docker 真实失败原样保留；真实模型商业 API/真实 Vault 写入/跨用户验证未做；制度性问题保留待批准。
- 结论：POC-13.2 收尾后待用户验收，不进入 POC-14。
