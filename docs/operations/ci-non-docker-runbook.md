# 非 Docker CI 手册（POC-11.1）

> 最后核实：2026-12-23

- Workflow：`.github/workflows/poc11-non-docker.yml`
- Job：`non-docker-windows` / `non-docker-linux` / `docker-status-out-of-scope`（仅提示）
- 两个 Job 都执行 `npm ci`（缺它会导致 `ERR_MODULE_NOT_FOUND`）。
- Windows 额外跑 `test:platform`（DPAPI）与 `sandbox:windows:status`。
- Linux 上 Windows 沙箱为 `not_applicable`（状态脚本会报 `isWindows=false`）。
- 不调用 Docker，不安装 Docker，不需要管理员。
- 原有 `poc09-ci.yml`（含 Docker Job）未修改；其 Docker 失败单列 out of scope。
