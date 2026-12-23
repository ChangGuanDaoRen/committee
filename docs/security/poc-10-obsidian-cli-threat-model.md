# POC-10：Obsidian CLI 威胁模型

> 最后核实：2026-12-23

## 1. 资产

| 资产 | 风险 |
|---|---|
| 用户 Vault 正文 | 泄露、篡改、误删 |
| Vault 内附件与图片 | 同上 |
| `.obsidian` 配置 | 插件/主题被替换 → 持久化后门 |
| Committee 审计日志 | 被绕过 → 无法追责 |
| 本机路径 | 泄露用户名与目录结构 |

## 2. 威胁与对策

| 威胁 | 对策 | 验证 |
|---|---|---|
| Agent 拼 `obsidian <任意命令>` | 无 shell 工具，只能调 `knowledge.*` 工具 | KT23/KT24 |
| Agent 传 `eval` 执行 JS | `eval` 在禁止集合，代码层拒绝 | OC20 |
| Agent 用 `command id=` 执行未登记命令 | `command`/`commands` 禁止 | OC20 |
| Agent 删除/移动笔记 | `delete`/`move`/`rename` 禁止，且无对应工具 | OC20/KT23 |
| Agent 装插件/换主题 | `plugin*`/`theme*`/`snippet*` 禁止 | OC20 |
| Agent 覆盖用户笔记 | `create` 不允许 `overwrite`；已有笔记只能提案 + CAS | OC22/PW5/KT22 |
| 路径穿越到 Vault 外 | `validateRelativePath` 拒绝绝对路径与 `..` | OC26/OC57 |
| 命令注入 | `spawn(shell:false)` + argv 数组 | OC13/OC14/KT27 |
| 操作错 Vault | 每条命令强制 `vault=`，同名拒绝 | OC18/OC40/OC42 |
| 输出过大拖垮进程 | stdout/stderr 上限 | OC11/OC12 |
| CLI 卡死 | 超时 + SIGTERM/SIGKILL | OC10 |
| 应用未就绪被当成成功 | 错误分类 + fail-closed | OC7/OC34/OC36 |
| 通过搜索结果泄漏无权文档 | 逐条来源授权 + 不返回总数 | KS5/SV10-6 |
| 笔记内容做提示词注入 | 文档视为不可信数据；系统指令与权限不来自文档 | 见 knowledge-management-security.md |
| 宿主机路径泄漏 | Adapter/Vault 目录/API 均不返回路径 | OC37/SV10-3/IL19 |

## 3. 明确不做

- 不自动安装/更新 Obsidian
- 不修改 PATH
- 不杀用户 Obsidian 进程
- 不修改 `.obsidian`、插件、主题、Sync 设置
- 不用 Local REST API 插件替代官方 CLI
- 不为接入而要求安装社区插件

## 4. 剩余风险

| 风险 | 级别 | 说明 |
|---|---|---|
| 真实 Vault 写入未验证 | **High** | 只用合成 CLI 验证过写入；真实 CLI 写入链路未跑（不允许写用户 Vault） |
| CLI 版本升级导致输出格式变化 | Medium | 解析失败标 `raw`，不伪造字段 |
| 提示词注入 | Medium | 权限不来自文档，但模型仍可能被诱导说错话（不影响实际权限） |
| 用户同时编辑导致提案 stale | Low | CAS 拒绝覆盖，需重新提案 |
| 命令行长度限制 | Low | 8000 字节硬上限，超限拒绝 |
