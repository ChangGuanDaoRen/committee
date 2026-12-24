# POC-11.2 验收手册

> 最后核实：2026-12-24

```bash
npm ci
npm run test:non-docker          # 全量非 Docker（排除 tests/docker/** 与 docker-integration）
npm run test:platform            # Windows DPAPI 真机测试
npm run sandbox:windows:test     # 编译并运行 12 项隔离判据，生成证据
npm run sandbox:windows:status   # 读取证据并打印判据表
npm run poc10
npm run poc11
npm run poc11:1
npm run poc11:2                  # POC-11.2 综合演示（20 步）
git diff --check
```

## 期望

- `test:non-docker`：1248 pass / 0 fail / 0 skip（71 个文件）。
- `sandbox:windows:test`：12 PASS / 0 FAIL / 0 UNKNOWN（本机）。
- `sandbox:windows:status`：`readiness = verified`，证据时间在 7 天内。
- 4 个演示全部 `演示完成`，临时目录 `已清理：true`。
- `poc11:2` 第 14–15 步展示沙箱状态；第 16 步 Root `not_enrolled`；
  第 17 步治理 `governance_not_activated`；第 18 步 `production_readiness = not_ready`。

## Linux

`sandbox:windows:status` 必须显示 `readiness = not_applicable`（不是 verified）。

## Docker

不在本机运行 Docker；Docker CI 结果单列，见 `poc09-ci.yml` 的真实运行记录。
本手册不包含任何 Docker 验证步骤。
