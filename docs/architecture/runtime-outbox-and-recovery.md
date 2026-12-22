# 架构：Runtime Outbox 与崩溃恢复（POC-09）

## 1. 问题

POC-08 的 `startRun`：

```
appendEvents([RunRequested])   ← 自带事务，立即提交
putOutbox({commandId, ...})    ← 另一个事务
```

中间崩溃 → 有 Run 无 Outbox → 僵尸 Run。

## 2. 修复：原子提交

```
db.transaction(() => {
  appendEventsInTransaction([RunRequested])
  putOutboxInTransaction({commandId, ...})
})
```

任一失败整体回滚。不存在「有 Run 无 Outbox」的中间态。

## 3. 状态机

```
                ┌──────────────────────────────┐
                ↓                              │
pending ──claim──→ claimed ──dispatch──→ dispatching ──→ delivered ──→ acknowledged
                │        │                     │
                │        │ lease 过期          │ 抛错
                │        ↓                     ↓
                │   [必须探测 Worker]      outcome_unknown
                │        │                     ↑
                │        ├─ 存活 → resume_monitoring
                │        └─ 已死 → outcome_unknown
                │
                ├─→ retryable（仅当无派发证据）
                ├─→ blocked（Adapter 缺失等）
                └─→ dead_letter（人工）
```

## 4. 为什么 Lease 过期不能直接重试

Worker 可能已经：
- 调用了模型 API（产生费用与副作用）
- 执行了工具（改变了外部状态）
- 写入了 Artifact

重复派发会产生第二次副作用。因此：

```
lease 过期 → 必须探测 Worker/容器实际状态
  ├─ 存活     → resume_monitoring（继续观察，不重发）
  ├─ 已死     → outcome_unknown（可能已执行，不能重跑）
  └─ 探测失败 → require_manual_review
```

**只有「无任何派发证据」才允许 `retry_safe_dispatch`。**

## 5. Recovery 决策优先级

从严到宽：

1. Run 已终态 → `terminal_reconciled`（只收尾 Outbox）
2. 已有 `outcome_unknown` → `mark_outcome_unknown`（禁止改判）
3. `blocked` / `dead_letter` → `require_manual_review`
4. 无任何派发证据 → `retry_safe_dispatch`
5. 已派发 → 探测 Worker
6. Worker 已死 → `mark_outcome_unknown`
7. 探测不确定 → `require_manual_review`

## 6. 数据模型

```sql
CREATE TABLE run_outbox (
  command_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  adapter_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- POC-09 新增
  request_fingerprint TEXT,
  lease_until_ms INTEGER,
  claimed_by TEXT,
  claimed_at TEXT,
  container_id TEXT,
  worker_pid TEXT,
  dispatched_at TEXT,
  acknowledged_at TEXT
);
```

## 7. 并发安全

`claimOutbox` 用条件 UPDATE + `changes` 检查：

```sql
UPDATE run_outbox
SET state = 'claimed', attempts = attempts + 1, ...
WHERE command_id = ? AND state IN ('pending', 'retryable')
```

`changes === 1` 才算认领成功。不依赖应用层锁，不需要读后写。

## 8. 已知限制

| 限制 | 说明 |
|---|---|
| 单 Writer | 依赖 ADR-IMPL-001（每数据目录一个 Writer） |
| 无自动重试 | 有意设计：不确定的执行不能自动重跑 |
| 探测能力依赖 Docker | 无 Docker 时只能 `require_manual_review` |
| 无分布式 Lease | 单机模型，不做跨节点协调 |
