# ADR-058：多主体隔离用 resourceScope.sourceIds/projectIds

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

在既有 `resourceScope` 增加可选 `sourceIds` / `projectIds`（空 = 不限）；
纳入委派子集校验（不扩权）；在 Knowledge Policy Gate 强制（命中 Mandate 至少一条覆盖）。

## 理由

1. 扩展现有授权模型而不是另建一套并行权限系统。
2. 默认拒绝、可组合、委派不扩权、与执行时来源一致。

## 验证

MP1–MP15（15 项多主体测试）。
