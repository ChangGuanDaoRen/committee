# ADR-102：Host Model Request Reservation 与 Usage Ledger

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

Provider 调用前先预留 Model Request/Token；reserve 在单进程内原子且 requestId
幂等；失败/超时仍计入 Attempt；UNKNOWN 保守计入预留 Token；成功按 Provider
usage 结算。Ledger snapshot 可由宿主持久化并在重启后恢复。
