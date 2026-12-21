# ADR-017：旧项目迁移只做只读盘点与 dry-run，不实现导入

- 状态：已实施（POC-06）
- 日期：2026-12-21
- 范围：技术决策

## 背景

`C:\central` 有大量个人工作记录、决策、历史资料；`C:\tools\my-agent` 有 Agent 运行时资产。直觉上可以做迁移工具把它们导入 Committee。

## 决策

**本阶段只实现 metadata-only 扫描器 + dry-run 计划。不实现 Import Executor。**

`executeImport()` 永远抛 `MIGRATION_IMPORT_NOT_IMPLEMENTED`。

## 理由

1. **个人资料不是组织事实**：`central/decisions/` 里的是个人判断记录，不是有效决议。
2. **文件名不是证据**：不能因为路径含「决策」就转成 Decision。
3. **误判代价高**：一旦把私人笔记导入成委员会公共知识，撤销很难。
4. **必须人工审阅**：每条候选都标 `requiresHumanReview: true`。
5. **可验证的「不实现」**：把拒绝写进代码（抛错）比写在文档里更可靠。

## 代价

- 用户仍需手动审阅每一条候选。
- 未来实现导入时要重新设计审批流程。

## 替代方案

| 方案 | 否决理由 |
|---|---|
| 直接批量导入 | 会把个人资料变成组织事实，不可逆 |
| 按路径自动映射成 Decision | 文件名不是证据 |
| 只写文档不写代码 | 「不实现」无法验证 |

## 验证

- `MG19`：`executeImport` 永远抛错
- `MG18`：所有计划条目 `producesOfficialFact: false`
- `MG13`：历史决策只建议为 `personal_private`
- CLI `--import` exit 2
