# 架构：Obsidian CLI 命令策略

> 最后核实：2026-12-23

## 1. 三档分级

### 只读（默认允许）

`version` `help` `vaults` `vault` `files` `folders` `folder` `file` `read` `search`
`search:context` `backlinks` `links` `unresolved` `orphans` `deadends` `outline`
`tags` `tag` `properties` `property:read` `tasks` `templates` `template:read` `wordcount`

### 受控写（需 Mandate + 审批；部分需内部授权）

`create` `append` `prepend` `property:set` `property:remove` `task`
`daily:append` `daily:prepend`

其中：

- `create` 默认**不允许** `overwrite`；只有提案应用流程可以带内部开关。
- `append` / `prepend` 只允许 Agent Managed 目录（`06-Logs/Agent-Reports/`）。
- `create` 允许 Agent Draft（`98-Agent-Drafts/`）与 Managed 根。
- `property:set` / `property:remove` 属于真实文件变更，走同一授权 + 审计。

### 明确禁止（普通 Agent 永不可达）

- 删除/移动：`delete` `move` `rename` `trash`
- 历史/同步：`history*` `sync*` `diff`
- 插件/主题/片段：`plugin*` `theme*` `snippet*`
- 应用控制：`reload` `restart` `open` `workspace` `tabs` `recents`
- 开发者接口：`eval` `dev:*`
- 任意命令：`command` `commands` `hotkey` `hotkeys`
- Base/书签：`base:*` `bases` `bookmark` `bookmarks`
- 搜索视图：`search:open`
- 模板插入：`template:insert`

## 2. 代码强制

`buildArgv()` 在构造 argv 之前完成全部校验：

1. 命令必须在 SPECS 中登记且不在禁用集合
2. 写命令必须 `allowWrite === true`
3. 内部开关必须 `allowInternal === true`
4. Vault 内命令必须提供 vault
5. 参数必须在声明列表内，未知参数直接拒绝
6. `path` 必须通过 `validateRelativePath`
7. `content` 必须有字节上限
8. `format` / `limit` 取值受限

任何一步失败都抛稳定错误码，**不 fail-open**。

## 3. 路径规则

`validateRelativePath` 拒绝：

- 绝对路径（`/x`、`C:\x`、`C:/x`）
- 反斜杠（强制 `/`）
- `.` / `..` / 空段
- 首尾空白、控制字符
- 超过 512 字符

内部一律用 `path=<精确相对路径>`，不用 `file=<名称>`（同名文件会歧义）。

## 4. 正文保真

- 正文允许换行与制表符（Markdown 必需），其余 C0 控制字符拒绝。
- 含 `content` 的写命令自动追加 `raw` 开关，避免 CLI 把 `\n` 当转义序列解释。
- `property:set` 的 `value` 无 `raw` 开关，因此含反斜杠时直接拒绝（不保证字节保真就不写）。

## 5. 为什么不用「白名单 + 正则」判命令

正则匹配字符串可以被大小写、空白、参数注入绕过。这里的白名单是**结构化的**：
命令名是 Map 键，参数是固定键集合，开关是固定集合。没有「先拼接再检查」的环节。
