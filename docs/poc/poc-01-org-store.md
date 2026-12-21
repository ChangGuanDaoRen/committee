# POC-01：Org Store 技术原型

> 日期：2026-12-21（初版），2026-12-21 加固（POC-01.1）
> 阶段：POC-01 / POC-01.1（受控技术验证）
> 结论：**Org Store 原型已达成七项验收目标；POC-01.1 完成六项边界加固，测试从 31 项增至 77 项全部通过。** 这仍是存储层原型，不代表组织系统已可用。

## 0. POC-01.1 加固摘要

初版通过后重新审查，发现六个真实边界问题（均有复现读数），已修复：

| 问题 | 初版实际行为 | 加固后 |
|---|---|---|
| 暴露原始数据库连接 | `store.db` 可直接 `DELETE FROM org_event`，历史被静默抹除 | 不再暴露；测试需用专用辅助模块显式开启 |
| 事件无数据库级保护 | 任何拿到连接的人可 UPDATE/DELETE 历史 | 加 BEFORE UPDATE / BEFORE DELETE 触发器，抛 `ORG_EVENT_APPEND_ONLY` |
| 幂等指纹不完整 | 只比 eventType + payloadHash；不同 streamId、不同 actorRef 被判为重复 | 指纹覆盖 streamId + eventType + payload + actorRef；时间戳不参与 |
| JSON 规范化有碰撞与非法输出 | `[undefined]` 与 `[null]` 都成 `"[null]"`；`{a:fn}` 输出非法 JSON `{"a":undefined}` | 严格子集：拒绝 undefined 数组元素、function、symbol、bigint、循环引用、非普通对象、NaN/Infinity |
| 单流契约未落地 | 任意 streamId 可写，投影却只有单一 `org` 标识 | 只接受 `org`，其它值抛 `ORG_UNKNOWN_STREAM` |
| 数据库版本缺失 | 靠 `CREATE TABLE IF NOT EXISTS` 静默兼容 | `PRAGMA user_version` 独立版本；低于当前则显式迁移，高于当前则拒绝打开 |
| 异步事务静默失效 | `transaction(async fn)` 先 COMMIT 再跑 await，事务语义丢失 | 拒绝 async 回调与返回 Promise 的回调，错误码 `DB_ASYNC_TRANSACTION_UNSUPPORTED` |
| 并发竞争未真验证 | E2 是同线程顺序调用两次 | 新增 worker_threads + SharedArrayBuffer 屏障的真并发测试 |

## 1. 本轮要验证什么

只验证一件事：**组织数据能否可靠保存、更新、恢复、重建。**

不含：Root 认证、真实组织、真实委员、会议、Runtime、模型、MCP、工具、界面、数据迁移。

## 2. 技术选型与依据

| 选择 | 依据 | 风险 |
|---|---|---|
| Node.js 26（`v26.13.1`） | 本机既有运行时；`node:test`、`node:sqlite` 均为内置 | Node 26 属当前 LTS 线，需随官方升级 |
| JavaScript ES Modules | 与既有项目一致；无编译步骤 | 无 |
| `node:sqlite`（SQLite `3.54.1`） | 零第三方依赖；同步 API 简单；WAL、外键、唯一约束、在线备份齐全 | **官方标记 Release Candidate，API 可能变动** |
| SQLite WAL | 读写并发更好；崩溃恢复成熟 | 需注意 `-wal`/`-shm` 侧车文件 |
| `node:test` | 内置，无需测试框架依赖 | 无 |

### 2.1 对 `node:sqlite` RC 风险的处置

不让领域层依赖具体驱动 API：

- `src/persistence/database-adapter.mjs` 是唯一 `import 'node:sqlite'` 的地方。
- 对外只暴露：`openDatabase / transaction / exec / run / get / all / integrityCheck / foreignKeyCheck / backupTo / close`。
- `org-store.mjs` 只使用这层接口，不出现任何 SQLite 专有调用。
- 换驱动时只需重写适配层，领域逻辑与测试不动。

### 2.2 为什么不用 JSONL 或外部数据库

| 方案 | 否决理由 |
|---|---|
| 纯 JSONL 文件 | 无法提供唯一约束与跨表事务；并发写要靠自建锁，容易出错 |
| Postgres / MySQL | 需要常驻服务与凭据管理，违背本轮「最小依赖、本地可跑」 |
| 内存数据库 | 无法验证持久化、备份与崩溃恢复 |
| ORM / 查询构建器 | 本轮只有 3 类事件，抽象成本高于收益 |

## 3. 数据模型

### 3.1 事件（唯一历史事实）

表 `org_event`，只追加：

| 字段 | 说明 |
|---|---|
| `event_id` | 主键；重复提交同 id 时按请求指纹判定是否同一件事 |
| `stream_id` | 流标识（POC-01/POC-02 固定 `org`） |
| `stream_revision` | 流内版本，从 1 开始，与 `stream_id` 组成唯一约束 |
| `event_type` | 本轮仅 `PrincipalRegistered` / `CommitteeCreated` / `MembershipGranted` |
| `schema_version` | **事件结构版本**（`EVENT_SCHEMA_VERSION`），与数据库版本无关 |
| `occurred_at` / `recorded_at` | 业务发生时间（调用方可给）/ 落库时间（系统生成） |
| `actor_ref` | 操作者引用（测试为合成值）；**参与请求指纹** |
| `idempotency_key` | 可空；非空时全表唯一 |
| `payload_json` | 规范 JSON（键排序） |
| `payload_hash` | payload 规范化后的 SHA-256 |
| `request_hash` | **请求指纹**：streamId + eventType + payload + actorRef 的 SHA-256 |

**只追加有两层保护**：

1. 应用层：`org_event` 没有任何 UPDATE/DELETE 代码路径。
2. 数据库层：`BEFORE UPDATE` / `BEFORE DELETE` 触发器 `RAISE(ABORT, 'ORG_EVENT_APPEND_ONLY: ...')`。

**必须如实说明的边界**：以上两层只能挡住「通过 SQL 连接」的修改。拥有数据库文件写权限的人可以绕过 SQLite 直接改字节，本设计不试图防范这种攻击。若需要防篡改，必须引入哈希链、外部签名或外部审计副本——那是后续阶段的事，不是当前能力。

### 3.2 流版本（并发仲裁点）

表 `org_stream`：每个流一行，记录 `current_revision`。写入时校验 `expectedRevision`，不匹配即拒绝。

### 3.3 投影（可重建的当前状态）

| 表 | 内容 |
|---|---|
| `org_projection_principal` | 主体 |
| `org_projection_committee` | 委员会（含 `parent_id`） |
| `org_projection_membership` | 成员关系（主体 × 委员会 × 角色） |
| `org_projection_state` | 投影已应用到的最后事件 |

投影是**视图**：可以被清空、被重建，重建结果必须与事件重放一致。测试 D 系列直接验证这一点。

### 3.4 一致性如何保证

事件插入、流版本更新、投影更新在**同一个 SQLite 事务**（`BEGIN IMMEDIATE`）内完成。任何一步失败整体回滚，不存在「事件写了、投影没写」。

## 4. 已实现的能力

| 能力 | 实现位置 | 状态 |
|---|---|---|
| 数据库打开/关闭、WAL、busy_timeout、外键 | `database-adapter.mjs` | 已实现、已测试 |
| 数据库结构版本（`PRAGMA user_version`）与显式迁移 | `database-adapter.mjs` / `org-store.mjs` | 已实现、已测试 |
| 同步事务（拒绝异步回调） | `database-adapter.mjs` | 已实现、已测试 |
| 事件追加（含 payload 规范化与哈希） | `org-store.mjs` `appendEvent` | 已实现、已测试 |
| 事件读取（按流、按版本） | `readEvents` / `readAllEvents` / `currentRevision` | 已实现、已测试 |
| 幂等（请求指纹：streamId+eventType+payload+actorRef） | `appendEvent` / `requestFingerprint` | 已实现、已测试 |
| 只追加保护（应用层 + 数据库触发器） | `schema.mjs` `TRIGGERS_SQL` | 已实现、已测试 |
| 不暴露原始数据库连接 | `openOrgStore` 返回对象 | 已实现、已测试 |
| 单流契约（只接受 `org`） | `assertStreamId` | 已实现、已测试 |
| 版本冲突检测 | `appendEvent` `expectedRevision` | 已实现、已测试 |
| 投影同步更新 | `applyEventToProjection` | 已实现、已测试 |
| 投影重建 | `rebuildProjection` | 已实现、已测试 |
| 投影一致性自检 | `verifyProjectionConsistency` | 已实现、已测试 |
| 完整性检查（integrity_check / quick_check / foreign_key_check） | `checkIntegrity` | 已实现、已测试 |
| 只读检查（不改字节） | `inspectOrgStore` | 已实现、已测试 |
| 在线备份 | `backupTo` | 已实现、已测试 |
| 严格 JSON 规范化 | `canonical-json.mjs` | 已实现、已测试 |

## 5. 测试结果

命令：`npm run test:persistence`（等价 `node --test tests/persistence/`）

```
ℹ tests 77
ℹ pass 77
ℹ fail 0
ℹ skipped 0
ℹ duration_ms ≈ 3000
```

按验收项对应：

| 验收项 | 测试文件 | 项数 | 结果 |
|---|---|---|---|
| A 基本写入 | `a-basic.test.mjs` | 3 | 通过 |
| B 幂等 | `b-idempotency.test.mjs` | 5 | 通过 |
| C 版本冲突 | `c-revision.test.mjs` | 4 | 通过 |
| D 投影重建 | `d-rebuild.test.mjs` | 5 | 通过 |
| E 并发写入 | `e-concurrency.test.mjs` | 5 | 通过 |
| F 完整性与损坏检测 | `f-integrity.test.mjs` | 5 | 通过 |
| G 备份与恢复 | `g-backup.test.mjs` | 4 | 通过 |
| H 只追加边界（POC-01.1） | `h-append-only.test.mjs` | 7 | 通过 |
| I 幂等请求语义（POC-01.1） | `i-idempotency-semantics.test.mjs` | 10 | 通过 |
| J JSON 规范化边界（POC-01.1） | `j-canonical-json.test.mjs` | 12 | 通过 |
| K 单流/版本/异步事务（POC-01.1） | `k-contracts.test.mjs` | 13 | 通过 |
| L 真并发版本竞争（POC-01.1） | `l-revision-race.test.mjs` | 4 | 通过 |

### 5.1 关键测试的做法

- **E3 真并发写入**：用 `worker_threads` 起 20 个线程同时写同一数据库文件，断言事件总数 20、eventId 无重复、版本连续 1..20、完整性通过。
- **E4 并发幂等**：8 个线程用同一 `eventId` + 同一幂等键同时写，断言最终只有 1 条事件。
- **L1–L4 真并发版本竞争**（POC-01.1 新增）：`worker_threads` + `SharedArrayBuffer` 屏障，所有 worker 先读到同一 `expectedRevision`，再由最后一个到达者 `Atomics.notify` 放行，同时进入提交。断言恰好 1 个成功、其余全部 `ORG_REVISION_CONFLICT`、只新增 1 条事件、版本连续、投影一致、失败者无任何副作用。**这不是顺序调用两次冒充并发**。
- **F2 截断文件**：把数据库截断到 1/3，断言报 `DB_CORRUPT` 或 malformed，并断言文件字节数与内容未被改写。
- **F4 页级损坏**：把数据页字节改成 `0xff`，断言 `integrity_check` 发现异常，且检测过程不改写文件。
- **G3 损坏后恢复**：破坏主库后从备份复制恢复，断言事件数、投影与备份时刻一致，且备份文件本身未被改动。
- **H2/H3 只追加**：直接用原始连接执行 `UPDATE` / `DELETE`，断言被触发器 `ORG_EVENT_APPEND_ONLY` 阻断，且事件内容未变。
- **H4 已知边界**：故意摘掉触发器改历史，断言「投影与事件重放不一致」可被发现，并明确记录「有文件控制权的人能改」不在防护范围。
- **K6 老库迁移**：手工造一个 POC-01 结构（无 `request_hash`、`user_version=0`）的库，断言打开时自动迁移到当前版本、老事件保留、可继续写入、且旧行不会被误判为新请求的幂等命中。
- **K8/K9 异步事务**：断言 `transaction(async fn)` 与「返回 Promise 的同步函数」都被拒绝且整体回滚，不留部分提交。

### 5.2 测试中发现并修复的真实缺陷

**第一轮（POC-01）**：C2、E2 失败，错误码是 `DB_ERROR`，期望 `ORG_REVISION_CONFLICT`。

原因：`database-adapter.mjs` 的事务包装把事务体内抛出的领域错误统一包成了 `DatabaseError`，吃掉了 `OrgStoreError.code`。

修复：事务体内抛出的 `ORG_*` 领域错误原样上抛，只有 SQLite 原始错误才包装分类。

**第二轮（POC-01.1）**：K1 首次运行失败。

原因：测试把 `streamId: undefined` 期望为「拒绝」，但实现把 `undefined` 当默认值取 `'org'`。

判定：这是**测试写错了，不是实现错了**。`undefined` 取默认值是有意行为（与读接口默认参数一致）。已修正测试为「`undefined` 取默认、`null`/空串/其它值拒绝」，而不是改实现去迎合错误断言。

## 6. 数据安全

| 要求 | 做法 | 证据 |
|---|---|---|
| 测试库只在临时目录 | 每个测试用 `fs.mkdtempSync(os.tmpdir())` 建独立目录 | `tests/persistence/helpers.mjs` |
| 测试结束清理 | `t.after` + 进程退出兜底注册表；Windows 句柄释放失败时短暂重试 | 复跑后 `/tmp/committee-[a-g]*-*` 无残留 |
| 不碰 `C:\central` | 代码中无任何该路径引用 | 全仓库检索无匹配 |
| 不碰 `C:\tools\my-agent` 运行数据 | 同上 | 同上 |
| 不接触真实密钥/Token | 无网络、无凭据读取 | 代码无 `fetch`、无 vault 读取 |
| 不提交数据库文件 | `.gitignore` 忽略 `*.db`、`*.db-wal`、`*.db-shm`、`*.sqlite*` | 提交前 `git status` 无数据库文件 |
| 不提交日志与临时数据 | `.gitignore` 忽略 `logs/`、`*.log`、`tmp/`、`data/` | 同上 |

## 7. 已知限制与风险

### 7.1 技术限制

1. **`node:sqlite` 是 Release Candidate**。API 可能在 Node 后续版本变动。缓解：适配层隔离；但适配层本身需要随 Node 升级维护。
2. **单进程单写者模型**。本轮靠 SQLite 写锁与 `BEGIN IMMEDIATE` 保证安全，没有跨进程协调、没有分布式锁、没有多节点写入。多进程同时写同一文件在测试中可行（E3），但这不是生产级多写者方案。
3. **同步 API 阻塞事件循环**。`node:sqlite` 是同步的，长查询会阻塞。本轮数据量极小，未暴露问题；大表或复杂查询需要异步方案或分批。
4. **单流设计**。本轮所有事件写在 `org` 一个流里。按实体分流、跨流事务、全局顺序与因果，都还没设计。
5. **投影只覆盖三类事件**。增加事件类型需要同时改投影规则与测试。
6. **没有事件 schema 演进机制**。`schema_version` 字段存在，但没有 upcast/迁移路径。
7. **没有加密**。数据库文件是明文的。未来若存敏感组织信息，需要文件级或字段级加密方案。
8. **没有访问控制**。Org Store 本身不做鉴权，任何能打开文件的人都能读写。这在 POC-01 范围内，但 POC-03 之前必须补上边界。
9. **只追加保护不是防篡改**。触发器只挡 SQL 层 UPDATE/DELETE；有数据库文件写权限的人可绕过（H4 已实测并记录）。防篡改需哈希链或外部签名，未实现。
10. **单流全局串行**。所有写入排在同一流，事件量上去后写入吞吐受限。这是有意的简化，不是疏忽。
11. **`org_projection_membership.role` 是技术债**。POC-01 把职务放在成员表里，与 POC-02 设计（职务独立为 RoleAssignment）冲突，需在 POC-02 迁移掉。

### 7.2 未验证的假设

| 假设 | 现状 |
|---|---|
| 事件量到万级、十万级时投影重建仍可接受 | **未验证**，当前最多几十条 |
| 崩溃中断（进程被 kill）后 WAL 自动恢复到一致状态 | **未验证**，只验证了文件损坏检测与备份恢复 |
| 多进程（非线程）并发写同一文件的行为 | 部分验证（多连接交替），未做多进程压测 |
| Windows 文件锁与杀毒软件交互 | **未验证** |

## 8. 是否建议进入 POC-02

**建议进入，但有一个阻塞性待决项。**

理由：

- POC-01 七项验收 + POC-01.1 六项加固全部达成，77 项测试守住。
- 存储层抽象已隔离驱动，后续换驱动不需重写领域层。
- 事件 + 投影 + 版本 + 幂等 + 只追加这套骨架，足够支撑 POC-02 的实体建模。
- 单流选择已明确落地（非“假接口”），POC-02 不再受此阻塞。
- POC-02 领域模型设计已交付：`docs/poc/poc-02-domain-model-design.md`。

阻塞项：

- **D-8：撤销成员资格时，其有效职务是级联撤销还是挂起。** 这是唯一会改变核心不变量（「任何 `active` RoleAssignment 的 Membership 必然 `active`」）的选择。未定之前不应开始 POC-02 实现，否则要返工。

其余 D-1～D-14 多数只影响事件目录大小或后续扩展，可以边实现边定，但 D-8 不行。

不建议现在做的：

- 不要在 POC-02 里同时做授权和会议，那会把三个未验证的假设叠在一起。
- 不要为了让 Org Store「看起来完整」而提前加大量未使用的事件类型。

## 9. 复现方式

```bash
cd C:\committee
node --version          # 期望 v26.x
npm run test:persistence
npm run poc01           # 临时目录演示，结束自动清理
```

## 10. 文件清单

| 文件 | 作用 |
|---|---|
| `src/persistence/database-adapter.mjs` | 唯一接触 `node:sqlite` 的适配层；同步事务、版本、完整性、备份 |
| `src/persistence/canonical-json.mjs` | 严格 JSON 规范化（拒绝 undefined/function/symbol/bigint/循环/非普通对象） |
| `src/persistence/schema.mjs` | 表结构、触发器、迁移、DB/事件双版本、单流常量 |
| `src/persistence/org-store.mjs` | 事件追加、请求指纹、单流约束、版本、投影、重建、完整性、备份 |
| `tests/persistence/helpers.mjs` | 临时目录、清理、样例事件 |
| `tests/persistence/raw-access.mjs` | 测试专用：显式开启原始连接、绕过触发器 |
| `tests/persistence/a-basic.test.mjs` | A 基本写入（3） |
| `tests/persistence/b-idempotency.test.mjs` | B 幂等（5） |
| `tests/persistence/c-revision.test.mjs` | C 版本冲突（4） |
| `tests/persistence/d-rebuild.test.mjs` | D 投影重建（5） |
| `tests/persistence/e-concurrency.test.mjs` | E 并发写入（5） |
| `tests/persistence/e-writer.worker.mjs` | E 写线程 |
| `tests/persistence/f-integrity.test.mjs` | F 完整性与损坏检测（5） |
| `tests/persistence/g-backup.test.mjs` | G 备份与恢复（4） |
| `tests/persistence/h-append-only.test.mjs` | H 只追加边界（7，POC-01.1） |
| `tests/persistence/i-idempotency-semantics.test.mjs` | I 幂等请求语义（10，POC-01.1） |
| `tests/persistence/j-canonical-json.test.mjs` | J JSON 规范化边界（12，POC-01.1） |
| `tests/persistence/k-contracts.test.mjs` | K 单流/版本/异步事务（13，POC-01.1） |
| `tests/persistence/l-revision-race.test.mjs` | L 真并发版本竞争（4，POC-01.1） |
| `tests/persistence/e-race.worker.mjs` | L 屏障竞争线程 |
| `scripts/poc-01-demo.mjs` | 端到端演示脚本 |
| `docs/poc/poc-02-domain-model-design.md` | POC-02 领域模型设计（只设计，未实现） |
