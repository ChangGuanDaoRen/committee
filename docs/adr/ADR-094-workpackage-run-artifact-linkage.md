# ADR-094：WorkPackage → Run → Artifact → Review 关联

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

Run 完成后必须 linkRun/linkArtifact 并 submitForReview；`complete` 需要独立 `knowledge.work.review` 动作，
执行主体（Agent）默认没有该动作，不能自行批准自己的成果。
