# POC-11.1 验收手册

> 后续版本：Windows 原生隔离的 12 项判据与证据链见
> `docs/operations/poc-11-2-acceptance-runbook.md`。

> 最后核实：2026-12-23

```bash
npm ci
npm run test:non-docker     # 1225+ 项
npm run test:cross-store
npm run poc10
npm run poc11
npm run poc11:1
npm run sandbox:windows:status
```

## 关键期望

- 非 Docker 全绿、0 skip。
- `poc11:1` 演示的每一步 output 都是预期结果；临时目录已清理 true。
- `sandbox:windows:status`：`partially_verified`（7 项 PASS / 1 UNKNOWN）。
- 生产 `production_readiness = not_ready`。

## 不做的操作

不运行真实 Vault 写入（`obsidian:live-smoke`）、不注册 Root、不激活治理、不使用 Docker。
