# 架构：Obsidian CLI 请求调度与缓存（POC-11）

> 最后核实：2026-12-23
> 实现：`src/knowledge/cli/obsidian-request-scheduler.mjs` / `scheduled-adapter.mjs` / `obsidian-batch.mjs`

## 1. 为什么需要调度器

POC-10 每次查询都新起一个 CLI 进程。批量查询一个项目（列表 + 每文档元数据 + 链接）
会瞬间放大成几十个进程，既慢又互相干扰。

## 2. 调度语义

| 规则 | 值 |
|---|---|
| 同一 Vault 读并发 | 2（可配） |
| 全局读并发 | 6（可配） |
| 同一 Vault 写入 | **严格串行**（promise 链锁） |
| 相同只读请求 | 飞行中合并（coalescing） |
| 只读缓存 TTL | 3 秒（默认，可配） |
| 缓存容量 | 500（LRU 淘汰） |
| 写入后 | **立即失效该 Vault 的缓存** |

槽位在**授予瞬间同步计数**（早期版本在 await 之后再计数，导致 pump 重复放行同一批槽位；
已修复并有测试覆盖）。

## 3. 缓存什么 / 不缓存什么

- 缓存：listFiles / listTags / listProperties / search / backlinks / outgoingLinks /
  unresolvedLinks / orphanDocuments / deadendDocuments / outline / fileInfo /
  wordCount / vaultInfo / listVaults。
- **不缓存**：`readDocument`（CAS 必须实时读）、`documentExists`、`getStatus`。.

## 4. 权限与缓存的关系

调度器**不做权限判断**，它位于 Knowledge Policy Gate 之后。
缓存键是 `vault + command + stable(args)`，不包含主体；因此调用方必须先过门禁。
撤销 Mandate 后门禁在进服务前就拒绝，缓存不会被命中。

## 5. 指标

`requested / executed / succeeded / failed / timedOut / cacheHits / coalesced /
avgMs / p95Ms / perVault / perCommand`。
不记录正文、不记录本机路径。

## 6. 批量查询

`obsidian-batch.mjs`：`getProjectContext` / `getDocumentsMetadata` / `resolveLinks`。
官方 CLI **没有**多命令模式（实测 `help`），因此批量 = 调度器编排多个独立命令，
每条仍然单独校验与单独失败上报（部分失败不会被掩盖）。
批量条数有上限（`BATCH_LIMITS`）。
