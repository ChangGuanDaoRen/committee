# ADR-136：异步 WorkPackage Evidence Finalization

## 状态
Accepted（POC-12.5）

## 决策
- `workService.finalizeEvidence()` 为异步流水线：重新授权每个来源 → 经 Knowledge Source
  Service / Obsidian 官方 CLI 重新读取 → 对实际正文重算 SHA-256 并与 Manifest 比较；
  同时重新验证 Artifact 实际 Hash/大小、Run 身份与 Engine Build、Tool Journal Invocation、
  Criteria Evaluation。
- Evidence Snapshot（schema v2）持久化到 append-only `work_evidence_snapshot`，包含来源
  Verification ID/时间/Decision Ref、Artifact 实际 Hash、Run/Tool/Criteria 完整事实，
  不可用事实显式标记 unavailable/unverified 并阻止对应必需 Criteria 通过。
- Evidence Hash 只覆盖稳定事实（不含时间戳/随机 Verification ID），使 Complete 前重新验证
  在事实未变时与 Review 绑定 Hash 一致；任何事实变化都会使旧 Review Stale。
- `submitForReview` / `submitReview` / `complete` 在配置了实时来源验证的实例上必须携带
  新鲜 finalizeEvidence 结果；旧同步 API 在没有实时证据时 fail-closed。
- Review Record + Review Event + Criteria Satisfaction + Snapshot Ref 在同一 Work Store
  事务提交；Complete 的 Criteria/Review Binding/Status/Event 同样在单事务提交。
- 复核人 Membership 失效后旧 Review 不能用于完成；`reviewConfirmed` 布尔审批继续拒绝。

## 后果
历史 WorkSourceVerified 事件不再能证明当前来源仍匹配；来源变化必须重新准备上下文与证据。
