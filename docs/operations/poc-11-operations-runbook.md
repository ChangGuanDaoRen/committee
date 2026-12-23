# POC-11 运维手册

> 最后核实：2026-12-23

## 1. 非 Docker 测试

```bash
npm run test:non-docker        # 排除 tests/docker/** 与 docker-integration
npm run test:all               # 原 node --test（含 Docker，本机全 skip）
npm run test:non-docker:list   # 列出被纳入/被排除的文件
```

## 2. 调度指标

```bash
# 通过控制台 Knowledge Work 页面查看；或 API：
GET /api/v1/knowledge/metrics?committeeId=...
```

指标含 requested/executed/succeeded/failed/timedOut/cacheHits/coalesced/avgMs/p95Ms。

## 3. 图谱

```bash
npm run knowledge:graph -- overview
npm run knowledge:graph -- project --project <projectId>
npm run knowledge:graph -- orphans
npm run knowledge:graph -- unresolved
```
（只读；需要本机配置 `data/knowledge-sources.json` 或 `COMMITTEE_KNOWLEDGE_SOURCES`）

## 4. Portable Profile

```bash
npm run knowledge:profile:export -- --output profile.json
npm run knowledge:profile:import -- --input profile.json --dry-run
npm run knowledge:profile:import -- --input profile.json --apply \
   --confirm-source <sourceId> [--allow-write <sourceId>] --output data/knowledge-sources.json
```

默认只读降级；未确认来源不写入；Vault 必须在本机存在且唯一。

## 5. 真实 CLI 写入冒烟（需用户显式授权；默认不运行）

```bash
npm run obsidian:live-smoke -- \
  --source <sourceId> --vault "<精确 Vault 名称>" --folder 98-Agent-Drafts \
  --confirm-write --acknowledge-test-note-remains
```
测试笔记不会自动删除；请自行在 Obsidian 中清理。

## 6. Windows 原生沙箱

```bash
npm run sandbox:windows:status
npm run sandbox:windows:verify     # 只报告状态，不自动运行探针
```

状态：`partially_verified`（3 项实测 / 7 项未验证）。
未达到 verified 之前**不开放**真实 Shell / MCP / 网络工具。

## 7. 安全基线

Root 未注册；治理未激活；真实导入锁定；SQLite 未加密；
Docker 不参与本阶段；Worker OS 隔离未验证时保持 fail-closed。
