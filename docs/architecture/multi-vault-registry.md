# 架构：多 Vault 与项目注册表

> 最后核实：2026-12-23

## 1. 只认已注册 Vault

Obsidian CLI 只能操作 Obsidian 认识的 Vault，不是任意磁盘目录。

- 不扫描磁盘找 Vault
- 不自动注册所有 Vault
- 不猜主 Vault
- 不自动创建 `.obsidian`
- 不把普通 Git 仓库当 Vault

发现流程只有一条：`obsidian vaults` → 人工在配置中显式注册。

## 2. 多 Vault 与多项目

一个 Vault 可以承载多个项目；一个项目可以跨多个 Vault。

```js
{ sourceId: 'obsidian-main',     vaultName: '...', displayName: '主知识库' }
{ sourceId: 'obsidian-research', vaultName: '...', displayName: '科研知识库' }

{ projectId: 'committee', displayName: 'Committee',
  primarySourceId: 'obsidian-main', relatedSourceIds: [] }
{ projectId: 'research', displayName: '科研',
  primarySourceId: 'obsidian-research', relatedSourceIds: [] }
```

项目注册时校验引用的来源必须已注册。

## 3. 外部仓库引用

普通 Git 仓库（未注册为 Vault）只能登记为 `external_repository`：

```js
{ sourceId: 'ext-committee-repo', sourceType: 'external_repository',
  referenceUrl: 'https://github.com/...' }
```

它的能力被强制为「只有 read，且无 search/backlinks/create/append/update」。
明确区分：

- `Obsidian CLI Managed Source` —— 可经 CLI 读写
- `External Repository Reference` —— 只是一个引用，不是 CLI 可操作来源

**不得谎称后者具备 Obsidian CLI 管理能力。**

## 4. 配置存放

`knowledge-sources.local.json`（项目根或 `data/`）或环境变量
`COMMITTEE_KNOWLEDGE_SOURCES` 指向的文件。`.gitignore` 已覆盖 `*.local.json` 之前需确认——
当前 `.gitignore` 尚未覆盖该文件名，**不要提交**；建议放在 `data/` 或 `temp/`（已忽略）。

配置里可以出现 Vault 名称，但**不写宿主绝对路径**。
