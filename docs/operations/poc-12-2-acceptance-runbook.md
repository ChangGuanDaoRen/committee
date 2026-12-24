# POC-12.2 验收手册

> 最后核实：2026-12-24

```bash
npm ci
npm run sandbox:windows:test
npm run sandbox:windows:status
npm run runtime:status
npm run engine:status
npm run test:non-docker
npm run poc12:1
npm run poc12:2
git diff --check
```

期望：Windows 12 项判据 PASS；`runtime:status` 明确 Worker Token/Job 独立验证 NOT VERIFIED；
`engine:status` 明确 my-agent NOT_INTEGRATED；`poc12:2` 多轮完成、per-run evidence valid、
取消 confirmed、超时 outcome_unknown、Workspace 清理 true；Linux 明确 not_applicable。
