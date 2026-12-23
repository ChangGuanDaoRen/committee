# 架构：WorkPackage 跨 Store 一致性（POC-11.1）

> 最后核实：2026-12-23

## 权威来源

| 事实 | 权威 |
|---|---|
| 工单状态/链接/清单引用 | work-package.db（事件只追加 + 投影） |
| Run 状态 | runtime.db |
| Artifact | runtime 的 artifact 存储 |
| 提案状态 | knowledge.db（knowledge_change_proposal） |
| 上下文文档版本 | 外部 Vault（清单只存 Hash 引用） |

**没有跨库分布式事务**。一致性靠：单库事务 + 引用式关联 + 只读对账 + 完整性审计。

## 对账分类（work-reconciliation.mjs）

| code | 含义 | 可自动恢复 |
|---|---|---|
| run_reference_missing | 工单引用的 Run 不存在 | 否（人工） |
| artifact_reference_missing | Artifact 未找到 | 否（人工） |
| proposal_reference_missing | 提案不存在 | 否（人工） |
| context_manifest_missing | 清单缺失 | 否（人工） |
| run_still_active | 工单已到 review/completed 但 Run 未终态 | 否（人工） |
| run_outcome_unknown | 关联 Run 结果不确定 | 否（必须人工核实） |
| ready_for_review | 所有 Run 终态 → 可调用 submitForReview | 是（显式动作） |
| completed_with_active_run | 完成态仍有活跃 Run | 否（人工） |
| missing_output | 完成但无产出 | 否（人工） |

`reconcile()` **只记录事件**，不修改任何工单状态；`ready_for_review` 只是建议。

## 故障注入矩阵

| 场景 | 结果 | 恢复 |
|---|---|---|
| Run 创建失败 | 工单停在 ready | 重新创建 Run 后 linkRun |
| Run 关联失败（崩在两步之间） | 工单 ready，无链接；对账不报错 | 重新 linkRun |
| Artifact 写入失败 | 无 artifact 链接 | 重试执行或人工 |
| Proposal 创建失败 | 无 proposal 链接 | 重新提交提案 |
| Obsidian 写入失败 | 提案 `failed`，工单不自动完成 | 重新提案（不自动重试） |
| 写入后状态更新失败 | 工单仍 running，对账给 ready_for_review | 显式 submitForReview |
| 进程崩溃 | 单库事务保证各自原子；引用可缺失 | 对账 + 重新链接 |
| Backup 失败 | 备份未产出；原库不受影响 | 重试备份 |
| Restore 后引用不完整 | integrity audit 报 WORK_* 错误 | 人工核对 previousDir |

未知状态（outcome_unknown）永不自动改判为完成或失败。
