# 架构：Obsidian 官方 CLI 集成

> 最后核实：2026-12-23
> 本机实测 CLI：`1.16.2 (installer 1.15.1)`，101 个命令，1 个已知 Vault（名称不写入仓库）

## 1. 为什么是官方 CLI

Obsidian Vault 不是普通文件夹：链接解析、属性、标签、任务、模板都依赖 Obsidian 自己的语义。
自己实现一套 Markdown 读写，会立刻产生第二套「什么算链接」的解释，长期必然与 Obsidian 不一致。

因此：

- **Vault 的读取、搜索、列表、标签、属性、任务、链接、创建、追加、属性修改，全部经官方 CLI。**
- Committee 不实现平行读写后端。
- 不使用 `fs.readFile` / `fs.writeFile` / `fs.rename` 操作 Vault 正文。
- 不修改 `.obsidian`、插件配置、主题配置。
- 不使用 Local REST API 插件作为依赖（它需要用户安装社区插件，且是另一条不受控通道）。

## 2. 分层

```
Agent
  ↓ 只能调用 Committee 工具（knowledge.*）
Tool Gateway（组织门禁 + 技术门禁 + 审批 + Permit + Journal）
  ↓
Knowledge Management Layer（来源注册表 + 来源服务 + 提案）
  ↓
Obsidian CLI Adapter（命令策略 + 参数校验 + 输出解析）
  ↓
Obsidian CLI Runner（spawn，shell:false，超时/输出上限）
  ↓
Obsidian 官方 CLI
  ↓
Vault
```

Agent 永远看不到 CLI，也永远拿不到「任意命令」能力。

## 3. 显式 Vault

所有 `vault` 内命令必须写成：

```
obsidian vault="<精确 Vault 名>" <command> path=<精确相对路径>
```

禁止依赖当前活动 Vault 或活动文件：

- `vault=` 缺失 → `OBSIDIAN_VAULT_REQUIRED`
- 依赖活动文件的开关（`active` / `open` / `newtab`）→ 明确拒绝
- 同名 Vault 存在多个 → `OBSIDIAN_VAULT_AMBIGUOUS`，拒绝执行
- 未知 Vault → `OBSIDIAN_VAULT_UNKNOWN`

## 4. Runner 安全约束

| 约束 | 实现 |
|---|---|
| 不经过 shell | `spawn(exe, argv, { shell: false })` |
| 固定可执行文件 | 只接受 PATH 中的裸命令名，拒绝路径 |
| 参数独立传递 | argv 数组，绝不字符串拼接 |
| 超时 | 默认 20s，先 SIGTERM 再 SIGKILL |
| stdout 上限 | 默认 4 MB |
| stderr 上限 | 默认 256 KB |
| 编码 | 强制 UTF-8 |
| 退出码 | 非零一律失败，并保守分类 |
| NUL | 一律拒绝 |

## 5. 真实 CLI 与合成 CLI

- **真实 CLI**：只用于 `version` / `help` / `vaults` 的只读探测；演示与测试**不写真实 Vault**。
- **合成 CLI**（`testing/fake-obsidian-cli.mjs`）：行为与真实输出格式对齐（JSON/TSV/纯文本、空结果用 `No X found.`），用于全部写入路径测试。
- 合成 CLI 不冒充「官方 CLI 已验证」：报告里明确区分 `implemented` 与 `verified`。

## 6. 能力探测

能力来自 `obsidian help` 的**实际输出**，不来自版本号硬编码：

1. `version` → 记录版本（不用于推断能力）
2. `help` → 解析命令清单、参数、开关
3. `vaults` → 判断应用是否就绪
4. 逐命令比对 `REQUIRED_COMMANDS`

状态四值：`ready` / `obsidian_cli_unavailable` / `obsidian_cli_incompatible` / `obsidian_app_unavailable`。

## 7. 已知限制

- CLI 输出格式可能随版本变化；解析失败会标 `parse_confidence=raw`，不会伪造字段。
- 写入内容经命令行参数传递，受 Windows 命令行长度限制（`MAX_OBSIDIAN_CLI_WRITE_BYTES = 8000`）。
- CLI 需要 Obsidian 桌面应用运行；本系统**不自动启动多个实例**、不修改 PATH、不自动更新。
