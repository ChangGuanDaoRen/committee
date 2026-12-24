# POC-12.1 验收手册

> 最后核实：2026-12-24

```bash
npm ci
npm run sandbox:windows:test      # 必须先生成/刷新证据（源码 hash 绑定）
npm run sandbox:windows:status
npm run runtime:status
npm run engine:status
npm run test:non-docker
npm run poc10
npm run poc11
npm run poc11:1
npm run poc11:2
npm run poc12
npm run poc12:1
git diff --check
```

## 期望

- Windows：`sandbox:windows:test` 12/12 PASS；`runtime:status` 组件 verified + Runtime 接入 valid；
  `engine:status` 明确 `real my-agent engine NOT_INTEGRATED`。
- `poc12:1`：多轮 3 次模型 / 2 次工具；per-run evidence valid；取消 `confirmed / cancelled`；
  timeout `outcome_unknown`；Workspace 清理 true；`productionReady=false`。
- Linux：Windows-only 测试明确 skip；`sandbox:windows:status` / `runtime:status` 显示 `not_applicable`；
  不伪造 PASS。
- 真实模型、`obsidian:live-smoke`、Docker、Root Enrollment、治理激活均不执行。
