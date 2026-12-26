# ADR-143：Evidence Snapshot Transactional Finalization

## 状态
Accepted（POC-12.6）

## 决策
`insertEvidenceSnapshotWithEvent()` 在 Work Store 单事务中提交 Evidence Snapshot、Snapshot Hash、
Finalization Event、Snapshot ID、WorkPackage ID、Evidence Hash、Actor Ref 与 Created At。
任一写入失败整体回滚，不留下 Snapshot 已写入但 Event 缺失的正常状态。

外部来源/Artifact/Tool Journal/Runtime 读取发生在事务前，形成稳定 Ref/Hash/时间/验证结果后再汇总；
跨 Store 事实通过 Evidence Snapshot + Saga/Reconciliation 处理，不伪装为单一 SQLite 事务。
Snapshot 读取时重新计算 Snapshot Hash 并校验 WorkPackage/Schema/Event 引用；篡改即不可信。
