# 知识档案域架构（POC-06）

> 状态：已实现（POC-06）

---

## 1. 定位

Knowledge Domain 是**独立的知识内容域**，不是组织事实的权威来源。

| 事实域 | 文件 | 权威内容 |
|---|---|---|
| Organization | `org.db` | Principal / Committee / Mandate / Meeting / Decision |
| Tool Execution | `tool-journal.db` | 工具副作用审计 |
| Runtime Run | `runtime.db` | 执行生命周期 |
| **Knowledge** | `knowledge.db` + `content/` | 知识内容与引用 |

**Org Store 仍是组织事实唯一权威。Knowledge 不能决定正式组织状态。**

---

## 2. 六类空间

```text
personal_private    ownerPrincipalId              只有 owner
member_memory       ownerPrincipalId              只有 owner
role_memory         committeeId + roleDefinitionId active RoleAssignment
committee_knowledge committeeId                    委员会有效成员
official_archive    committeeId + sourceRef        成员 + 源对象授权
execution_trace     committeeId + sourceRef        成员 + 源对象授权
```

### 2.1 归属混淆检查

`assertKindScope` 反向检查：

- `personal_private` / `member_memory` 不得带 `committeeId`
- `committee_knowledge` 不得带 `ownerPrincipalId`

避免「号称私有但实际归委员会」的混淆。

### 2.2 RoleAssignment 只作附加资格

`role_memory` 的访问需要：

1. 该 `roleDefinitionId` 的 **active** RoleAssignment
2. RoleAssignment 的 Membership 属于同一 `committeeId`
3. Membership 本身 active
4. 另有 Knowledge Mandate

撤销任命后立即失去访问（KN5 测试）。

---

## 3. 数据模型

```text
knowledge_event              只追加（SQL 触发器禁 UPDATE/DELETE）
  event_id, stream_revision, event_type, payload_json, request_hash, actor_ref

knowledge_projection_item    item 投影（可重建）
knowledge_projection_version 版本投影（UNIQUE(item_id, version)）
knowledge_projection_reference 引用投影（UNIQUE(item_id, source_type, source_id)）

knowledge_idempotency        幂等键
knowledge_stream             revision 计数
```

事件类型（5 类）：`KnowledgeItemCreated`、`KnowledgeVersionAdded`、`KnowledgeItemArchived`、`KnowledgeReferenceAdded`、`KnowledgeOfficialReferenceLinked`。

---

## 4. 内容寻址 Blob

```text
<root>/content/sha256/<前两字节>/<sha256>
<root>/temp/                      临时写入
```

写入流程：校验 MIME → 校验大小 → 计算 SHA-256 → 临时文件 → 原子 rename → 写事件。

读取：校验路径合法 → 读文件 → 校验 Hash → 返回。

相同内容重复写入幂等（`existed: true`）。

---

## 5. 版本

- 修改内容生成新版本，旧版本保留
- 每个版本有 SHA-256
- 归档后不能追加版本，历史版本仍可读
- 读取时重新校验 Hash

---

## 6. 官方档案引用

**不复制权威文本。** `official_archive` 只存：

```text
sourceType: org:decision | org:meeting | org:minutes | org:vote | org:proposal
sourceId:   dcs-xxx | mtg-xxx | ...
sourceHash: SHA-256(源对象投影行)
```

创建时校验源对象存在且属于同一委员会；读取时重新校验。

---

## 7. 访问控制（AND 组合）

```text
Trusted ActorContext
  && Knowledge Action Mandate
  && ResourceScope Match
  && Classification Match
  && Owner / Committee / Role Scope Match
  && Source Authorization（引用类）
```

任一失败即拒绝。**Root / Chair / 任何职务名称都不自动绕过。**

---

## 8. 搜索

逐项过 `checkScopeAccess`：未授权项不进入结果，不计入总数。返回 `{ results, returned, truncated }`，**不含全库 total**。

---

## 9. 备份与恢复

```text
<backup>/knowledge.db
<backup>/content/sha256/ab/<hash>...
<backup>/manifest.json     { manifestVersion, db.sha256, blobs[{hash,size}], stats }
```

- `verifyBackup`：校验 manifest / DB Hash / 每个 Blob Hash
- `restoreBackup`：先验证再复制；目标非空拒绝覆盖
- `findOrphanBlobs` / `findMissingBlobs`：只报告，不自动删除

---

## 10. 完整性检查

- 事件 revision 连续
- 幂等关系一致
- 投影与事件重放一致（`verifyProjectionConsistency`）
- 版本链完整
- Blob Hash 匹配
- 引用源存在
- 归档状态

---

## 11. 已知限制

1. **无静态加密**：`knowledge.db` 与 Blob 均为明文。**不适合作为密码管理器或秘密仓库。**
2. **无全文索引**：使用有界 LIKE 匹配；FTS5 未启用（避免兼容性风险）。
3. **无内容解析预览**：PDF / 图片只存储，不解析。
4. **单流单 Writer**：无并发写优化。
5. **引用校验依赖 Org Store 投影**：若 Org 投影损坏，引用校验会失败（这是期望的 fail-closed）。
