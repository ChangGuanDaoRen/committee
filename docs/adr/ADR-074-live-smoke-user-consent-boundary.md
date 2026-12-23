# ADR-074：真实 Obsidian Live Smoke 的用户授权边界

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

`obsidian:live-smoke` 必须同时提供 `--confirm-write` 与 `--acknowledge-test-note-remains`，
缺一即拒绝且不写任何东西；只写 Draft 根；唯一文件名不覆盖；写后重读校验 Hash；
不退化 fs、不重试；**没有删除能力**（测试笔记留给用户清理）。
自动化测试与 CI 不运行它；状态恒为 `live_write_not_verified`，直到用户本人执行。
