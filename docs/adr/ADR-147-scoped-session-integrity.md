# ADR-147：Scoped Session Integrity

## 状态
Accepted（POC-12.7）

## 决策
`agentSessions.integrity(actor, { committeeId })` 的结果必须严格对应当前 Principal + Committee 范围。
`AgentSessionStore.checkIntegrity(scope)` 支持局部范围只读检查，按 Session/Event/Checkpoint/Action Snapshot/Model Turn 关系验证同一范围内的完整性；全局 `checkIntegrity()` 与局部检查明确区分 `scope: 'global' | 'scoped'`。

局部结果不泄露其他主体/委员会的数据、计数或异常归属；全库存在异常不得伪装成当前主体局部失败。
检查不可用时返回 `status: 'unavailable'`、`ok: null`、`unavailable: true`，不把未知解释为通过。扫描只读，不修复、不删除。
