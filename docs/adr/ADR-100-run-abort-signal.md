# ADR-100：Run 级 AbortSignal 贯穿全链路

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

每个 Run 独立 AbortController；Signal 传入 Broker、Provider、Tool Proxy、
Bridge 和 Supervisor。禁止全局 AbortController；一个 Run 的取消不得影响其他 Run。
