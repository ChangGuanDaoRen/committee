# 架构：Portable Knowledge Profile（POC-11）

> 最后核实：2026-12-23
> 实现：`src/knowledge/profile/portable-profile.mjs`、`scripts/knowledge-profile.mjs`

## 1. 迁移什么

只迁移**来源与项目配置的结构**：sourceId / sourceType / displayName / vaultName /
accessMode / capabilities / 项目关联 / documentPatterns。
**不迁移 Vault 正文，不迁移任何凭据。**

## 2. 明确禁止导出的字段

`hostPath` `path` `absolutePath` `vaultPath` `privateKey` `credentialId` `apiKey`
`token` `sessionId` `kek` `dpapi` `instanceId` `dataDir` `dbPath` `password` `secret` …

两层防护：导出只用白名单字段；`validateProfile` 递归拒绝任何禁用键。

## 3. 导入

- **默认 dry-run**（`--dry-run` / 不带 `--apply`）。
- 在本机重新发现 Vault：缺失 → `blocked`；同名歧义 → `blocked`。
- 默认降级为 `read_only`；写能力必须 `--allow-write <sourceId>` 单独确认。
- 必须给 `--confirm-source`；未确认/blocked 的条目不会写入。
- 未知字段直接报错（不静默丢弃）；`profileHash` 不符即拒绝；更高 schema 拒绝。

## 4. 迁移与回滚

Profile 带 `schemaVersion`（当前 1）。导入写的是一个独立的本地配置文件
（`data/knowledge-sources.json`），回滚 = 恢复该文件。
