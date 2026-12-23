# ADR-055：WorkPackage 与 Runtime Run 分离

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

WorkPackage 是独立对象与独立库（work-package.db），
通过链接关联 Run / Artifact / Proposal；不复用 Run 状态机。

## 理由

1. 一个任务可能多次执行；一次执行不等于任务。
2. 两者生命周期与权威存储不同（Runtime vs Knowledge）。
3. 便于审计「依据哪些知识、谁做了什么、产出什么」。
