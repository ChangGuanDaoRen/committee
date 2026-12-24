# ADR-084：Portable Profile 导入绝不产生组织授权

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

- Profile 顶层字段白名单只允许 kind / schemaVersion / exportedAt / sources / projects / profileHash。
- `mandates` / `delegations` / `authorization` / `grants` / `roles` / `memberships` /
  `permissions` 等字段一律 `PROFILE_FORBIDDEN_FIELD`。
- 导入默认 `read_only`；写能力只能通过独立的 `--allow-write` 显式确认产生。

## 理由

Profile 来自其他设备，是不可信输入。允许它携带授权字段等于让文件变成 Mandate。
