# POC-06：本地控制台、知识档案与旧项目资产映射

> 日期：2026-12-21
> 阶段：POC-06（Local Control Panel / Knowledge & Archive / Legacy Inventory）
> 基线：`817520544b4fda617c34abec113ac3e8ce7e2bc0`（POC-05）
> 结论：**本地 Web 控制台（8 视图 / 22 API）、六类知识域（独立 knowledge.db + 内容寻址 Blob）、旧项目只读盘点与 dry-run 迁移规划均已实现并通过测试。总测试 570 项全部通过。**
> 边界：**没有真实 Root、真实组织、正式规则激活、真实数据导入。Demo 数据全部合成；未扫描任何真实旧项目路径。**

---

## 1. 本阶段解决了什么问题

POC-05 之后，Committee 已具备完整的组织治理能力，但只能通过脚本操作。POC-06 补三件事：

1. **可视化操作**：本地控制台，浏览器可用，但仍严格走公开 API 与授权门禁。
2. **知识沉淀**：独立知识域，六类空间，访问控制与组织授权 AND 组合。
3. **迁移门禁**：旧项目只读盘点 + dry-run 计划，不执行任何导入。

三者共同原则：**UI 不绕过 API，知识不成为组织权威，迁移不产生正式事实。**

---

## 2. 本地控制台

### 2.1 技术选择

| 项 | 选择 | 理由 |
|---|---|---|
| HTTP | `node:http` | 零依赖，够用 |
| 前端 | 原生 ESM + 原生 CSS | 不引入框架，保持可审计 |
| 构建 | 无 | 浏览器直接加载源码 |
| 第三方资源 | 零 | CSP 全部 `'self'`，无 CDN / 外部字体 |

### 2.2 八个视图

| 视图 | 内容 |
|---|---|
| Dashboard | 11 项统计（限制在可见委员会内）、完整性、Adapter |
| Organization | 委员会树、Principal、Membership、RoleDefinition、RoleAssignment |
| Authorization | Mandate（含 basisDecisionId）、Delegation |
| Governance | 会议 / 提案 / 表决 / 决议 / 纪要，标注 CANDIDATE · TEST ONLY |
| Runtime & Execution | 只返回自己的 Run 与 Tool Invocation |
| Knowledge & Archive | 六空间、可见项列表、创建表单（仅 test_only） |
| Migration Center | 来源、扫描状态、资产映射，标注 READ ONLY · DRY RUN ONLY · NO IMPORT |
| System & Integrity | 版本、schema、完整性、安全边界说明 |

### 2.3 22 个 API 端点

```
GET  /api/v1/session          POST /api/v1/session      DELETE /api/v1/session
GET  /api/v1/status           GET  /api/v1/dashboard
GET  /api/v1/organization/{committees,principals,memberships,roles}
GET  /api/v1/authorization/{mandates,delegations}
GET  /api/v1/governance/{meetings,proposals,votes,decisions,minutes}
GET  /api/v1/runtime/runs     GET  /api/v1/audit/tool-invocations
GET  /api/v1/knowledge/spaces GET  /api/v1/knowledge/items
POST /api/v1/knowledge/items  GET  /api/v1/knowledge/items/:id
POST /api/v1/knowledge/items/:id/{versions,archive}
GET  /api/v1/migration/{sources,status}
```

### 2.4 Server 安全措施

| 措施 | 实现 |
|---|---|
| 绑定 | 只 `127.0.0.1`；`0.0.0.0` 直接抛错 |
| Host 校验 | 只接受 `127.0.0.1` / `localhost` / `[::1]` |
| Origin | 写请求必须带 Origin 或 Referer，且必须是本地源 |
| CSRF | 32 字节随机 Token，绑定 Session，`timingSafeEqual` |
| Session | 进程内存，Token 不进 URL，Cookie `HttpOnly; SameSite=Strict` |
| Body | 1 MB 上限，强制 `application/json` |
| Rate Limit | 固定窗口，按 IP + 路径 |
| 安全头 | CSP（全 `'self'`）、nosniff、no-referrer、DENY、Permissions-Policy、no-store |
| CORS | **不设置** `Access-Control-Allow-Origin` |
| 错误 | 只返回稳定错误码与安全消息；5xx 统一「服务器内部错误」 |
| 身份 | **只来自 Session 的 ActorContext**，不接受 body/query 的 principalId |

### 2.5 三种运行模式

**`production_locked`（默认）**：无真实认证提供方，不提供 Demo 身份，不注册 Adapter，不加载候选规则，所有写操作拒绝。

**`test_only`（`npm run ui:demo`）**：临时工作区 + 合成数据 + 固定 Demo 别名，退出时清理。

**Locked Shell（`npm run ui:locked`）**：空库，只展示静态 UI 与未配置说明。

---

## 3. 知识档案域

### 3.1 六类空间与归属规则

| Space | 归属 | 访问条件 |
|---|---|---|
| `personal_private` | ownerPrincipalId | 只有 owner |
| `member_memory` | ownerPrincipalId | 只有 owner |
| `role_memory` | committeeId + roleDefinitionId | 该职务的 active RoleAssignment + Mandate |
| `committee_knowledge` | committeeId | 该委员会有效成员 + Mandate |
| `official_archive` | committeeId + sourceRef | 成员 + Mandate + **源对象授权** |
| `execution_trace` | committeeId + sourceRef | 成员 + Mandate + **源对象授权** |

**RoleAssignment 只作附加资格，不代替 Mandate。** 撤销任命后立即失去 role_memory 访问（测试 KN5）。

### 3.2 数据模型

```
knowledge.db（独立）
  knowledge_event            只追加，5 类事件
  knowledge_projection_item
  knowledge_projection_version
  knowledge_projection_reference

knowledge/content/sha256/ab/<sha256>   内容寻址 Blob
knowledge/temp/                        临时写入区
```

### 3.3 内容安全

- 允许：`text/plain`、`text/markdown`、`application/json`、`application/pdf`、`image/{png,jpeg,webp}`
- **拒绝**：`text/html`、`image/svg+xml`、`text/javascript`、可执行文件
- 文本 1 MB、附件 10 MB 上限
- Blob 标识必须是 64 位十六进制 SHA-256；路径越界双保险
- 读取时校验 Hash，篡改即抛 `KNOWLEDGE_BLOB_HASH_MISMATCH`

### 3.4 官方档案不复制权威文本

`official_archive` 只存 `sourceRef`（如 `org:decision:dcs-xxx`）与源 Hash。读取时重新校验源对象存在且属于同一委员会。**不复制 Decision / Minutes 的权威文本。**

### 3.5 搜索

逐项过访问策略：未授权项不进入结果，也不计入总数。返回 `returned` 而非全库总数（避免数量泄漏）。

### 3.6 备份与恢复

备份 = DB + 全部 Blob + manifest（含每个 Blob 的 Hash）。`verifyBackup` 校验 manifest / DB Hash / 每个 Blob；`restoreBackup` 先验证再复制，目标非空拒绝覆盖。孤儿 Blob 与缺失 Blob 只报告不删除。

---

## 4. 旧项目资产映射

### 4.1 严格限制

- 只允许两个固定别名：`central` → `C:\central`、`my-agent` → `C:\tools\my-agent`
- **默认 metadata-only**：只读路径 / 名称 / 扩展名 / 大小 / mtime，`contentRead=false`
- 不跟随 Symbolic Link / Junction / Reparse Point
- 路径越界检查
- 排除 `.git` / `node_modules` / cache / sessions / data / logs / temp
- 排除 `.env` / credential / secret / password / `*.key` / `*.pem` / `*.crt` / token / `id_rsa` / `*.sqlite` / `*.db` / `*.log` / `*.bak`
- 深度 8 / 文件数 5000 / 总大小 200 MB 上限
- **绝不写入源路径**

### 4.2 central 分类

9 类候选分类，**全部 `requiresHumanReview=true`**，置信度最高只到 medium。

关键约束：**历史决策只建议为 `personal_private`，绝不自动映射 `official_archive`。**

### 4.3 my-agent 资产映射

| 资产 | 去向 | 处理 |
|---|---|---|
| Agent Profiles | Principal / Membership | map_only |
| Agent Runtime | Runtime Adapter | keep_external |
| Tools | Tool Registry | evaluate |
| MCP Config / Model Config | — | **exclude**（不复制密钥） |
| Run History | Archive Reference | map_only |
| Knowledge / Memory | Knowledge Domain | map_only |
| Permissions | Mandate | evaluate（不照搬旧权限） |
| Session Data | 不迁移 | **exclude** |

### 4.4 不实现导入

`executeImport()` **永远抛 `MIGRATION_IMPORT_NOT_IMPLEMENTED`**。这让「不实现导入」成为可验证事实，而不是文档承诺（测试 MG19）。

---

## 5. 测试结果

| 命令 | tests | pass | fail | skip | exit |
|---|---:|---:|---:|---:|---:|
| `npm test` | 570 | 570 | 0 | 0 | 0 |
| `test:persistence` | 77 | 77 | 0 | 0 | 0 |
| `test:domain` | 110 | 110 | 0 | 0 | 0 |
| `test:authorization` | 90 | 90 | 0 | 0 | 0 |
| `test:gateway` | 51 | 51 | 0 | 0 | 0 |
| `test:runtime` | 75 | 75 | 0 | 0 | 0 |
| `test:governance` | 73 | 73 | 0 | 0 | 0 |
| `test:knowledge` | 29 | 29 | 0 | 0 | 0 |
| `test:migration` | 24 | 24 | 0 | 0 | 0 |
| `test:server` | 24 | 24 | 0 | 0 | 0 |
| `test:ui` | 17 | 17 | 0 | 0 | 0 |

演示：`poc01` ~ `poc06` 全部 exit 0，临时目录已清理。

### 5.1 测试驱动发现并修复的真实缺陷

1. **知识字段风格不一致**：store 返回 camelCase，access policy 用 snake_case，导致「自己创建的个人知识自己读不到」（`KNOWLEDGE_OWNER_REQUIRED`）与 `readContent` 读到 `undefined` 版本。统一加 `toScopeItem` 与双字段读取。
2. **引用类知识项未写 reference**：`createItem` 只写 Item 事件，`listReferences` 查不到。改为同批写入 reference 事件。
3. **事务错误码被包装**：`database-adapter` 只放行 `ORG_`/`RUN_`/`JOURNAL_`，`KNOWLEDGE_` 被包成 `DatabaseError`，丢失稳定错误码。
4. **领域错误被当成 500**：router 缺少 `mapDomainError`，归属拒绝返回 500，客户端无法区分「没权限」与「服务器故障」。
5. **登录接口被要求先登录**：`POST /api/v1/session` 被当作普通写请求，导致永远 401。

---

## 6. 安全边界

### 6.1 已验证

- 只绑 loopback；`0.0.0.0` 与外部 Host 拒绝
- 写请求强制 Session + Origin + CSRF
- 身份只来自 Session，body 里的 `principalId` / `actorRef` 不被采纳
- 无 `Access-Control-Allow-Origin`；CSP 全 `'self'`，无第三方域名
- 无 `.innerHTML` / `insertAdjacentHTML`（UI2 静态断言）
- 静态服务拒绝路径穿越、隐藏文件、`.map`、目录列表
- 错误响应不含路径 / 堆栈 / SQL / 凭据
- 生产模式无 Demo 身份、无 Adapter、无候选规则、无 `__internal`
- 知识访问 = Mandate AND 归属 AND 分类 AND 源授权
- 搜索结果逐项过滤，不泄漏他人私有知识（UI15）
- 迁移不读内容、不写源路径、不实现导入

### 6.2 仍未实现

| 项 | 状态 |
|---|---|
| 真实 Root 身份与凭据 | 未配置 |
| 正式治理规则 | 未激活（候选规则仅 test_only） |
| Worker OS 级沙箱 | 仍未实现（POC-04 遗留） |
| 数据静态加密 | 未实现（SQLite 与 Blob 均为明文） |
| 真实数据导入 | 未实现（只有 dry-run） |
| 同进程任意代码执行 | 仍可绕过模块级门禁；HTTP Server 不解决此问题 |
| 真实模型 / 真实工具 | 未接入 |
| 多节点 / 分布式 | 单机单 Writer |

**明确：不能把 SQLite 或 Blob 当作密码管理器或秘密仓库。** 当前没有可靠的静态加密密钥管理。

---

## 7. 复现方式

```bash
cd C:\committee
npm test                    # 570 项
npm run poc06               # 12 组 36 步端到端演示
npm run ui:demo             # 启动 Demo 控制台（临时数据，Ctrl+C 清理）
npm run ui:locked           # 启动 Locked Shell（无 Demo 身份）
npm run legacy:inventory -- --source central --dry-run   # 手动 dry-run（真实路径）
```
