# ADR-151：Parent-Owned Model Evidence Reconciliation

## 状态
Accepted（POC-12.8）

## 决策
建立 `src/knowledge/work/evidence-reconciliation.mjs`，逐 Request ID 对账 Usage Ledger（reserve/dispatchStarted/settled/unknown/attempts/usage）、Agent Session Store（Model Turn）与 Agent Event（dispatch 事件）。

- 权威范围：Provider 身份由 Parent 从受控 Adapter/Provider Registry 选取，写入 `agent_model_turn.provider_id`（schema v4 兼容迁移）；模型响应正文不可自报 Provider。
- 状态规则：Ledger UNKNOWN 与 Model Turn settled、Ledger settled 与 Model Turn unknown、单侧缺失、Usage 不一致、Provider 不一致均产生稳定 conflict 标记并进入 Evidence Snapshot；读取失败显式 `unavailable`，绝不转为空数组。
- 只有两个事实源均成功读取且确实无请求，才标记 `no_requests`；Review/Complete 对 conflict/unavailable fail-closed。
