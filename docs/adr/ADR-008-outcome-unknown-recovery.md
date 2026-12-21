# ADR-008：outcome_unknown 是一等状态，只经 reconciliation 收敛

- 状态：已实施（POC-04）
- 日期：2026-12-21
- 范围：技术决策

## 背景

Worker 崩溃、超时、连接断开时，无法确定模型请求或工具调用是否已经产生副作用。

## 决策

**引入 `outcome_unknown` 作为一等状态。它不是 `failed`，也不是 `completed`。**

规则：

1. 派发抛错 → `outcome_unknown`。
2. 等待终态超时 → `outcome_unknown`。
3. Worker 无终态事件就退出 → `outcome_unknown`。
4. 状态机禁止 `running → failed`，强制走未知态。
5. 只有 `reconcileRun` 能把它收敛到 `completed` / `failed` / `cancelled`，且必须给出依据。
6. 禁止自动重新派发模型或工具。

## 理由

1. 把未知当失败会掩盖可能已经发生的副作用，导致重复执行。
2. 把未知当成功会伪造结果，污染审计。
3. 人工核实后显式收敛，责任清晰且可追溯。

## 代价

- 需要人工介入处理未知状态（本阶段没有自动 reconciliation）。
- 状态机比「成功/失败」两态复杂。

## 验证

- `RT13`：`outcome_unknown` 不被误记为 `failed` 或 `completed`。
- `RT14`：只有 `outcome_unknown` 能 reconcile；非该状态抛 `RUNTIME_RUN_STATE_CONFLICT`。
- `poc04` 演示第 15 步展示断连后的状态。
