# 旧项目迁移规划架构（POC-06）

> 状态：已实现（POC-06，只读 dry-run）
> **本阶段不执行任何真实数据导入。**

---

## 1. 定位

本阶段交付的是**迁移门禁**，不是迁移执行器。

```text
Legacy Source
   ↓（metadata-only 扫描）
Inventory Record
   ↓（分类建议，全部需人工确认）
Migration Candidate
   ↓（用户审阅 —— 本阶段不实现）
Future Approved Import Plan
   ↓（本阶段不实现）
Knowledge Item / Archive Reference
```

**不能跳过人工审阅。**

---

## 2. 固定来源

| 别名 | 路径 | 角色 |
|---|---|---|
| `central` | `C:\central` | 个人工作记录、长期知识、决策、历史资料、工程台账 |
| `my-agent` | `C:\tools\my-agent` | 现有 Agent Runtime 与工具基础设施 |

不接受任意文件系统路径。`listSources()` 只返回 `pathHint`，不暴露完整绝对路径。

---

## 3. Scanner 限制

| 限制 | 值 / 行为 |
|---|---|
| 模式 | metadata-only（不读内容） |
| 深度 | 8 |
| 文件数 | 5000 |
| 总大小 | 200 MB |
| 符号链接 | 不跟随 |
| Windows Junction / Reparse | 不跟随 |
| 路径越界 | 拒绝 |
| 目录排除 | `.git` / `node_modules` / cache / sessions / data / logs / temp 等 |
| 文件排除 | `.env` / credential / secret / password / `*.key` / `*.pem` / `*.crt` / token / `id_rsa` / `*.sqlite` / `*.db` / `*.log` / `*.bak` |
| 权限错误 | 只记录摘要，不重试 |
| 写入源路径 | **绝不** |

---

## 4. central 分类

| 分类 | 典型路径 | 建议 Knowledge Kind |
|---|---|---|
| `personal_knowledge` | `notes/` | `personal_private` |
| `historical_decision` | `decisions/` | `personal_private` |
| `engineering_notes` | `committee/` | `personal_private` |
| `operations_record` | `install/` | `personal_private` |
| `audit_record` | `audit/` | `personal_private` |
| `project_design` | 含「方案/规划/设计」 | `personal_private` |
| `source_code` | `.mjs` / `.js` / `.py` | **null（不建议进知识库）** |
| `temporary_file` | `temp/` / `.bak` / `.log` | **null（建议排除）** |
| `unknown` | 其它 | null（需人工判断） |

**关键：历史决策只建议为 `personal_private`，绝不自动映射 `official_archive` / Decision / Mandate。**

全部 `requiresHumanReview = true`；置信度最高只到 `medium`。

---

## 5. my-agent 资产映射

| 资产 | Committee 去向 | 处理 |
|---|---|---|
| Agent Profiles | Principal / Membership | `map_only` |
| Agent Runtime | Runtime Adapter | `keep_external` |
| Tools | Tool Registry | `evaluate` |
| MCP Config | Tool Adapter | `exclude`（不复制密钥） |
| Model Config | Model Provider | `exclude`（不复制 API Key） |
| Run History | Archive Reference | `map_only` |
| Knowledge / Memory | Knowledge Domain | `map_only` |
| Permissions | Mandate | `evaluate`（不照搬旧权限档位） |
| Session Data | 不迁移 | `exclude` |

---

## 6. 计划状态

```text
candidate     可考虑导入（仍需人工确认）
excluded      明确排除
needs_review  需人工判断
blocked       被规则阻断
```

每条目都带 `producesOfficialFact: false`。

---

## 7. 不实现导入

```js
export function executeImport() {
  throw migrationError(MIGRATION_ERROR.IMPORT_NOT_IMPLEMENTED, '...');
}
```

CLI 的 `--import` 直接 `exit 2`。这使「不实现导入」成为**可验证事实**（测试 MG19）。

---

## 8. CLI

```bash
node scripts/legacy-inventory.mjs --source central --mode metadata-only --dry-run
node scripts/legacy-inventory.mjs --source my-agent --dry-run
```

- 摘要到 stdout（不含逐条路径）
- 详细清单写到系统临时目录唯一文件夹 + SHA-256（不进 Git）
- 真实路径不存在时输出 `NOT SCANNED`，不伪造

`--root <临时目录>` 仅用于测试合成目录。

---

## 9. 本阶段未做

- 未扫描真实 `C:\central`
- 未扫描真实 `C:\tools\my-agent`
- 未读取任何文件内容
- 未写入任何旧项目路径
- 未修改任何旧项目 Git 状态
- 未实现 Import Executor
