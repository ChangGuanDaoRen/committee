# ADR-110：Acceptance Criteria 持久化与快照

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

WorkPackage 存 acceptanceCriteria（criterionId/description/verificationKind/
required/status/evidenceRefs）。prepare 时冻结定义；评估只改 status/evidence；
Agent 不能修改标准或自行 complete；人工复核独立。
