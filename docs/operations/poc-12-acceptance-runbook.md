# POC-12 验收手册

> 最后核实：2026-12-24

```bash
npm ci
npm run sandbox:windows:test     # 12 项隔离判据 + 证据（Windows）
npm run sandbox:windows:status   # 组件级状态
npm run runtime:status           # 组件 vs Runtime 接入证据
npm run test:non-docker          # 全量非 Docker（Windows: 1264；Linux 会 skip Windows-only 集成）
npm run poc10
npm run poc11
npm run poc11:1
npm run poc11:2
npm run poc12                    # POC-12 综合演示（44 步；Linux 输出 not_applicable）
git diff --check
```

## 期望

- Windows：`poc12` 44 步全部执行；总结 `agentRunExecuted=true`、`appContainer=true`、`provider=fake`、`workerNetwork=none`、`toolCount>=1`、`runStatus=completed`、`artifacts=1`、`workStatus=review_required`、`reconciliation=complete`、`临时目录已清理：true`。
- Linux：`poc12` 明确 `not_applicable`，不伪造 PASS。
- `runtime:status`：Windows 上 `Runtime 接入证据 valid`（跑过一次 run 后）；Linux `not_applicable`。
- `production_readiness` 始终 `not_ready`。

## 不做

不运行真实模型、不运行 `obsidian:live-smoke`、不使用 Docker、不注册 Root、不激活治理。
