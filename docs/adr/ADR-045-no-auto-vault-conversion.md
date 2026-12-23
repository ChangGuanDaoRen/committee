# ADR-045：普通项目目录不自动转换为 Vault

- 状态：已实施（POC-10）
- 日期：2026-12-23

## 决策

普通 Git 仓库/文件夹不会被自动创建 `.obsidian`、不会自动当 Vault 使用。
只能登记为 `external_repository`（只读引用，无 CLI 能力）。

## 理由

1. 在用户项目里创建 `.obsidian` 是改变用户工程结构（不可接受）。
2. 未被 Obsidian 注册的目录本来就不能经 CLI 操作；假装能操作只会产生错误。
3. 必须区分「Obsidian CLI 可管理来源」与「外部仓库引用」。

## 代价

- 用户要管理项目文档，需先在 Obsidian 中把它注册为 Vault。
