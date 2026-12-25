# ADR-123：Agent Checkpoint 与 UNKNOWN 恢复

## 状态
Accepted（POC-12.3）

## 决策
Checkpoint 保存：Session/Run/Turn、Agent State、Context Manifest、Conversation Hash、已完成 Tool IDs、已结算/未结算 Model Request IDs、Budget、Deadline、Engine Build Hash。

恢复规则：
1. 未派发模型请求可安全继续；
2. 已派发但结果未知的模型请求不得自动重发；
3. 已完成工具调用不得自动重复执行；
4. 不可确认结果的工具调用保持 UNKNOWN；
5. 已取消 Run 不允许继续；
6. Checkpoint Hash/Engine Build 不匹配拒绝恢复；
7. 不安全恢复隔离，不伪造成功。

## 后果
重启后由 `reconcileRun()` 对账；Dispatching 状态的 Run 只能转 `outcome_unknown`，不自动重新派发。
