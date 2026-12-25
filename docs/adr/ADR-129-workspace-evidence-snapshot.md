# ADR-129：WorkPackage Evidence Snapshot Integrity

## 状态
Accepted（POC-12.4）

## 决策
WorkPackage Review Snapshot 必须包含：
- Artifact 实际 SHA-256/大小/MIME（从 Artifact Store 重新读取）；
- Tool Journal 真实 Invocation ID、Tool ID、Outcome、Authorization Ref；
- Run 状态、Principal、Engine Build Hash；
- Context Manifest ID/Hash、Source IDs/来源 Hash 验证；
- Criteria Definition 与 Evaluation Snapshot。

Review Record append-only；`complete()` 重新计算 Artifact/Source/Tool/Run Evidence Hash，任何变化使旧 Review stale。Review Record 与 Event 在同一 Work Store 事务写入。
