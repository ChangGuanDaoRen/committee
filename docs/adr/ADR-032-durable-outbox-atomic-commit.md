# ADR-032：Run 事件与派发命令必须原子提交

- 状态：已实施（POC-09）
- 日期：2026-12-22

## 背景

POC-08 的 `startRun` 先 `appendEvents`（自带事务，立即提交），
再 `putOutbox`（另一个事务）。中间崩溃会留下「有 Run 无 Outbox」的僵尸 Run。

## 决策

新增 `run-store.appendEventsWithOutbox(events, outboxInput, options)`：
两者在**同一 SQLite 事务**中提交，任一失败整体回滚。

## 理由

1. 僵尸 Run 永不派发、永不到终态，Recovery 也无法判断（没有派发证据但也不能确定没派发）。
2. 拆成两个事务的「补偿式」写法（写失败就标 blocked）仍然留下中间态窗口。
3. 单事务是唯一能保证「要么都有、要么都没有」的方式。

## 代价

- Outbox 与事件必须在同一个 Store（`runtime.db`）。若将来拆库，需要改用两阶段提交或 Saga。
- `startRun` 不能再在事务外做任何可能失败的操作。

## 验证

OB1–OB4，含 OB2「Outbox 写入失败时 Run 事件整体回滚」。
