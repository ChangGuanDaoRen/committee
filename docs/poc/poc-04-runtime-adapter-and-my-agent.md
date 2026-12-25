> **历史阶段说明（POC-12.3）**：本文件记录 POC-04 的 my-agent 受控接入方案。POC-12.3 已退役该 Runtime Adapter；Committee 现在使用自有的 Committee Native Agent Engine（`src/agent-engine/`）。本文件不再代表当前架构依赖关系。

# POC-04：Runtime Adapter 与受控 Agent 执行

> 日期：2026-12-21
> 阶段：POC-04（Runtime Adapter & Controlled Agent Execution）
> 基线：`97fc7e5826b946ae041216b72c3607a2355cd2a8`（POC-03）
> 结论：**Runtime Adapter 合同、Capability Manifest、Adapter Registry、Runtime Policy Gate、独立 Run 事实域（事件/投影/Outbox/Artifact）、Run Proof、Fake Adapter、my-agent 独立 Worker + 受控 stdio Bridge、Gateway-only Tool Proxy 均已实现并通过测试。总测试 403 项全部通过。**
> 边界：**没有真实 Root、真实组织、真实模型调用、真实文件/进程/网络工具。** my-agent 接入使用真实源码，但模型响应来自本机 loopback fixture。

---

## 1. 本阶段解决了什么问题

POC-03 解决了「谁可以执行一次工具」。POC-04 要解决「谁可以启动一次模型执行，以及执行引擎可以请求什么」。

三个问题必须同时回答：

```text
1. 这个主体有没有权力启动执行？      → Organization Policy Gate（runtime.run.start）
2. 这个执行引擎能不能安全承担？      → Runtime Policy Gate（AND）
3. 执行中请求工具，还能不能用？      → 每次重新走 Tool Gateway
```

关键架构约束：

- Runtime 不拥有组织权力，不签发 Mandate，不产生组织事实。
- Runtime 不决定调用者身份。
- Runtime 不能直接执行工具，所有副作用经 Tool Gateway。
- 三个事实域（Org / Tool Journal / Run Store）物理与语义都分离。

---

## 2. POC-03 安全边界修复（本阶段强制前置）

### 2.1 ActorContext 绑定签发实例

**缺陷**：全局 `assertTrustedActorContext` 只能证明「某个 Authenticator 签发过」，不能证明是**当前实例**签发的。A 实例签发的测试身份可以直接操作 B 实例。

**修复**：

- `actor-context.mjs` 增加模块私有 `WeakMap`（context → issuerBrand）。
- brand 只能由 `createAuthenticatorBrand()` 产生，由 `WeakSet` 保护，外部无法伪造。
- `TestAuthenticator` 增加**同步** `assertContext(context, { now })`：
  1. 先走统一校验（伪造 / 过期 / 撤销）；
  2. 再要求 `isContextIssuedBy(context, brand)`；
  3. 最后要求 session 仍在本实例会话表内。
- `openCommittee` 把 `commands` 与 `gateway` 的 `assertContext` 都绑到本实例认证器。

用同步而非异步是刻意的：授权写命令不能出现「Promise 忘了 await」的漏洞。

### 2.2 公开 API 收敛

**缺陷**：`src/index.mjs` 原本导出 `issueActorContext`（能自签任意身份）、`assertTrustedActorContext`、`createOrganizationService`（未授权底层写服务）、`openOrgStore` / `openToolJournal`（原始数据库对象）；所有模式都返回 `__internal`；`exports` 有 `./internal/*` 通配。

**修复**：

| 项 | 修复后 |
|---|---|
| 公开导出 | 只有 `openCommittee`、`MODES`、错误类型、只读常量 |
| `__internal` | **只在显式 `test_only` 模式存在**；生产模式该属性不存在 |
| 生产认证器 | 不接受外部注入实例（`isSystemAuthenticator` 品牌检查） |
| test_only 认证器 | 只接受系统创建的实例，伪造 `{testOnly:true}` 对象被拒 |
| `exports` | `{".": "./src/index.mjs"}`，无通配子路径 |

### 2.3 新增安全回归测试

`tests/authorization/public-api-boundary.test.mjs`（16 项）：公开导出白名单、exports 无通配、生产模式无 `__internal`、生产模式无 store/org/auth/journal、A 实例身份不能操作 B 实例、伪造 testOnly 对象被拒、外部自定义生产认证器被拒、撤销/过期后失效、未授权命令不写事件。

---

## 3. Runtime Adapter

### 3.1 合同

11 个必需方法：`describeCapabilities`、`attestIdentity`、`prepare`、`startRun`、`cancelRun`、`getResult`、`inspectRun`、`streamEvents`、`collectArtifacts`、`estimateCost`、`close`。`resumeRun` 可选。

`assertCleanInvocationContext` 在运行时拒绝把 `store` / `db` / `journal` / `apiKey` / `privateKey` / `org` 等塞进 Adapter 参数。

### 3.2 Capability Manifest

12 个必须声明的布尔能力，**缺失默认 false**（不是 unknown，更不是 true）。

`unknown` 不等于 true：`hasCapability` 只在 `=== true` 时通过。

硬约束（声明即拒绝）：

- `nativeTools` / `directFileAccessTools` / `directProcessExecution` / `mcpTools` / `networkTools` 必须为 false；
- `gatewayProxyOnly` 必须为 true。

### 3.3 Registry

- ID 唯一，Manifest 严格校验，合同校验。
- `resolveForRun` 按「存在 → 启用 → 合同 → 身份」顺序检查。
- 身份字段不符即 `ADAPTER_IDENTITY_UNTRUSTED`。
- `testOnly` adapter 需 `allowTestAdapters` 才可注册。
- 不接受单次请求传入任意模块路径动态 import。

### 3.4 Runtime Policy Gate

纯函数，不读数据库、不改状态。检查：Adapter 存在 → 启用 → 身份已核验 → 模式允许（生产不接受 testOnly）→ `gatewayProxyOnly` → 原生能力为 false → 启动需 `textGeneration` → 风险 ≤ medium → 未知风险拒绝。评估异常转 deny（不 fail-open）。

与 Organization Gate 是 AND：任一 deny 都不得启动。

### 3.5 两个 Adapter

**Fake**（`adapters/fake-runtime-adapter.mjs`）：完整实现 11 个必需方法 + `resumeRun`，作为合同参考实现。支持故障注入（prepare/start/cancel/crash/outcomeUnknown/requestTool）。无任何真实副作用。

**my-agent**（`adapters/my-agent/`）：真实接入，见第 5 节。能力诚实声明 `resume: false`。

---

## 4. Run 运行事实域

### 4.1 三域分离

| 事实域 | 文件 | 权威内容 |
|---|---|---|
| Organization | `org.db` | Principal/Committee/Mandate 等组织事实 |
| Tool Execution | `tool-journal.db` | 工具副作用审计 |
| Runtime Run | `runtime.db` | 执行生命周期 |

三者物理文件不同、事件类型不同、投影不同、重建逻辑不同。测试 `RT6`/`RT7`/`RT8` 与演示第 17 步都断言了这一点。

### 4.2 Run 事件

16 类：`RunRequested`、`RunQueued`、`RunDispatchStarted`、`RunAccepted`、`RunStarted`、`RunProgressObserved`、`RunWaiting`、`RunResumed`、`RunCancelRequested`、`RunCancelConfirmed`、`RunCompleted`、`RunFailed`、`RunCancelled`、`RunOutcomeUnknown`、`RunReconciled`、`RunArtifactAttached`。

约束：

- 只追加（SQL 触发器禁 UPDATE/DELETE）。
- `run_sequence` 每 Run 从 1 连续；`stream_sequence` 全局递增。
- 幂等：同 `idempotencyKey` 必须同内容，否则 `RUN_IDEMPOTENCY_CONFLICT`。
- 投影与事件同事务。
- 支持重建与一致性校验。
- 高版本数据库拒绝打开。

### 4.3 状态机

13 个状态，显式转换表。刻意禁止：

| 禁止 | 原因 |
|---|---|
| `requested → running` | 必须先 `accepted` |
| `running → failed` | 断连应走 `outcome_unknown`，需核实 |
| `cancelling → cancelled` | 必须收到 `CancelConfirmed` |
| 任意 → `completed` | 只能从 `running` / `waiting` 正常结束 |

`outcome_unknown` 是一等状态，只能经 `reconcileRun` 显式收敛。

### 4.4 Outbox

状态：`pending` / `dispatching` / `delivered` / `blocked` / `outcome_unknown`。

与 `RunRequested` 的写入顺序：Run 落库 → 写 Outbox → prepare → `dispatching` → `startRun` → `delivered`。Outbox 写失败 → Run 标 `failed`，不静默跳过。

### 4.5 Artifact Store

- `artifactId` 白名单（字母数字、连字符、下划线，≤128），双保险拒绝路径分隔符与 `..`。
- 解析后校验路径必须落在根目录内。
- 临时文件后原子 `rename`，不覆盖既有。
- 8 MB 上限。
- 读取时校验 SHA-256，篡改即抛错。

---

## 5. my-agent 受控接入

### 5.1 为什么不走 Host Service

`kernel/runtime/host-service.mjs` 的 `createHostService()` 会自动创建 `ChildRunManager`，`runCoordinator` 检测到它就向模型注入 `child_run` 工具。因此「用自定义 runtime 隐藏原生工具」并不能保证模型只看见一个工具。

所以 Worker 里直接调用 `runCoordinator`，并显式传入：

```js
runtime = { tools: [committeeToolInvokeProxy] }
childRunManager: null
```

同时不调用 `createRuntime()`（会加载全套原生工具与 MCP）、不调用 `createHostService()`、不连接任何 MCP Server。

### 5.2 Worker

独立子进程，`spawn(process.execPath, [workerPath], { shell:false, windowsHide:true })`，环境变量白名单（不含任何密钥）。

- stdout 只输出协议 JSONL；日志全部走 stderr。
- 每个 Run 一个独立运行目录，不复用 my-agent 既有成员目录。
- 入口判断用 `pathToFileURL` 归一化（`import.meta.url` 是百分号编码的 file URL，直接与 `argv[1]` 比较在 Windows 上永不相等）。

### 5.3 Bridge Protocol

16 种消息类型，强制 `protocolVersion` / `messageId` / `type`。1 MB 单消息上限。严格 JSON 校验。按行解码支持分片。版本不符 / 未知类型 / 非法 JSON / 超大消息都有稳定错误码。重复 `messageId` 不重复处理。

### 5.4 Gateway-only 证明

`tests/runtime/my-agent-worker.test.mjs` 的 `MA1` 用真实 my-agent 跑一轮，断言：

```text
fixture.requests[0].toolCount === 1
fixture.requests[0].toolNames === ['committee_tool_invoke']
```

并逐一断言 `read` / `write` / `edit` / `glob` / `find` / `grep` / `process_run` / `search_sessions` / `remember` / `child_run` / `execution_context_read` 都不出现，`mcp__*` 也不出现。

`poc04:my-agent` 演示同样输出这两行读数。

### 5.5 身份不采纳

Worker 自报的 `principalId` / `membershipId` / `mandateIds` / `committeeId` 一律不采纳。Parent 从自己保存的 Run 上下文重建 `ActorContext`。`MA3` 与 `GP4` 断言这一点。

### 5.6 身份核验

`attestMyAgent` 检查：根目录存在、`package.json` name=`my-agent`、4 个关键源码文件存在、`runCoordinator` 真实导出。记录 `gitHead`、`packageVersion`、关键文件 SHA-256、`configurationFingerprint`。

本地实测 `gitHead = cfd52d0c917eca9f1e7c7ceb960fba8db2e61f52`，与期望参考版本一致。

### 5.7 故障处理

| 情形 | 处理 |
|---|---|
| 握手失败 | `BRIDGE_HANDSHAKE_FAILED`，Run `failed` |
| 派发抛错 | `outcome_unknown`（不盲目重试） |
| 等待终态超时 | `outcome_unknown` |
| Worker 无终态事件就退出 | `outcome_unknown` |
| 取消无法确认 | 保持 `cancelling`，不伪造 `cancelled` |

---

## 6. 测试结果

| 命令 | tests | pass | fail | skip | exit |
|---|---:|---:|---:|---:|---:|
| `npm test` | 403 | 403 | 0 | 0 | 0 |
| `npm run test:persistence` | 77 | 77 | 0 | 0 | 0 |
| `npm run test:domain` | 110 | 110 | 0 | 0 | 0 |
| `npm run test:authorization` | 90 | 90 | 0 | 0 | 0 |
| `npm run test:gateway` | 51 | 51 | 0 | 0 | 0 |
| `npm run test:runtime` | 75 | 75 | 0 | 0 | 0 |
| `npm run test:runtime-adapters` | 31 | 31 | 0 | 0 | 0 |
| `npm run test:runtime-bridge` | 6 | 6 | 0 | 0 | 0 |

演示：`poc01` / `poc02` / `poc03` / `poc04` / `poc04:my-agent` 全部 exit 0，且临时目录已清理。

**my-agent Worker 离线集成测试**：已执行（`tests/runtime/my-agent-worker.test.mjs`，6 项，使用真实 Worker + 真实 RunCoordinator + 真实 Agent Loop + 真实 Model Client + loopback fixture）。

**Live Model Smoke Test**：**未执行**。按任务书要求，只有显式 `COMMITTEE_POC04_LIVE_MODEL=1` 才执行，且不进入默认 `npm test`。本阶段未配置真实模型凭据。

---

## 7. 安全边界

### 7.1 已验证的安全保证

| 保证 | 测试 |
|---|---|
| 公开 API 不能自签身份或绕过门禁 | PA1–PA3 |
| 生产模式无 `__internal` | PA4–PA5 |
| A 实例身份不能操作 B 实例 | AB1 |
| 伪造 testOnly 认证器被拒 | AB3 |
| 生产模式不接受外部认证器 | AB4 |
| 未授权命令不写事件 | PA7–PA8 |
| Manifest 缺失能力默认 false | RM2 |
| unknown 不等于 true | RM3 |
| 原生能力声明 true 被拒 | RM4 |
| Runtime Gate 异常不 fail-open | RP8 |
| 双侧门禁 AND | RT2 |
| 任一拒绝不创建 Run 事件 | RT2 |
| 幂等与冲突 | RT4/RT5 |
| 三域物理与语义分离 | RT6–RT8 |
| 跨主体查询拒绝 | RT11 |
| 撤销 Mandate 后拒绝 | RT12 |
| outcome_unknown 不被误判 | RT13/RT14 |
| 模型可见工具严格为 1 个 proxy | MA1 |
| 无原生工具/MCP 工具泄漏 | MA1 |
| Worker 自报身份不被采纳 | MA3/GP4 |
| 工具经 Gateway 执行 | GP1 |
| 无授权时工具不执行 | GP2 |
| 终态后工具调用被拒 | GP3 |
| Artifact 哈希校验与防篡改 | 单元验证 |

### 7.2 仍未实现的安全机制

1. **进程内隔离**：同 Node 进程任意代码执行仍可 import 内部模块绕过门禁。`exports` 收敛只降低误用概率。
2. **OS 级沙箱**：Worker 是独立进程但**未**做 OS 级隔离（无容器、无 seccomp、无独立用户、无文件系统命名空间）。Worker 理论上可以读写任意路径。
3. **真实 Root 身份与凭据**：完全没有。`production_locked` 是唯一生产状态。
4. **真实工具**：只有 `demo.read` / `demo.write` / `demo.process` 三个模拟工具。没有真实文件、Shell、MCP、网络工具。
5. **Live 模型**：未接入真实模型凭据。
6. **多节点调度**：单机单 Writer，无分布式协调。
7. **my-agent Resume**：能力声明为 `false`，无法安全恢复已派发未确认的模型请求。
8. **Worker 资源限制**：无 CPU/内存/时间硬上限（只有 Adapter 层超时）。
9. **审批人身份**：`TestApprovalProvider` 不做审批人认证。

### 7.3 test_only 能力

`TestAuthenticator`、`TestApprovalProvider`、Fake Adapter、my-agent Adapter（`testOnly: true`）、Bootstrap 通道、所有 `__*ForTests` 钩子。

### 7.4 production_locked 能力

**无可用执行引擎**：不注册任何 Adapter，不接受任何认证器，所有命令与 Run 启动 fail-closed。

### 7.5 MyAgent Adapter 当前支持的能力

| 能力 | 声明 |
|---|---|
| textGeneration | true |
| streaming | true |
| cancellation | true |
| **resume** | **false** |
| inspect | true |
| artifactCollection | true |
| costReporting | unknown |
| gatewayProxyOnly | true |
| nativeTools / 文件 / 进程 / MCP / 网络 | 全部 false |

---

## 8. 遗留问题与下一阶段建议

### 8.1 真实遗留问题

1. **Worker 无 OS 级沙箱**。这是接入真实工具前的硬阻塞。当前 Worker 只靠「不传原生工具」保证模型看不见文件工具，但 Worker 进程本身仍有完整文件系统权限。
2. **my-agent Resume 不支持**。已诚实声明 `false`，调用返回 `RUNTIME_CAPABILITY_UNSUPPORTED`。要支持需要 my-agent 侧提供「已派发请求的幂等重放」语义，这属于对 my-agent 的改动，本阶段不做。
3. **`InvocationReceived` 在 Tool Journal 写两次**（POC-03 遗留），为可审计性做的取舍。
4. **Outbox 与 RunRequested 不是严格同一事务**。当前实现是 Run 落库后独立事务写 Outbox；Outbox 失败会把 Run 标 `failed`。严格同事务需要在 Run Store 里提供组合写入 API。
5. **Worker 崩溃检测依赖退出码与超时**。没有心跳机制，长时间无事件的 Run 只能等超时。
6. **Artifact 与 Run Store 不是同一事务**。Artifact 先落盘再记元数据，极端情况下可能出现「文件在、元数据缺」的孤儿文件。

### 8.2 下一阶段（POC-05）建议

1. **先补 Worker 隔离**：独立用户 / 容器 / 文件系统白名单，否则不应接入任何真实工具。
2. **再定会议制度**（Meeting / Proposal / Vote / Decision），这是 POC-05 的主题。
3. **真实 Root 凭据方案**仍需用户决定——这是所有真实部署的前置。
4. 若要接真实模型，先做 `COMMITTEE_POC04_LIVE_MODEL=1` 的 smoke test，并确认密钥只由 my-agent 本地配置加载、不进 Bridge Protocol 与 Run Store。

---

## 9. 复现方式

```bash
cd C:\committee
node --version                 # 期望 v26.x
npm test                       # 403 项
npm run test:runtime           # 75 项
npm run poc04                  # 18 步演示（Fake Adapter）
npm run poc04:my-agent         # 真实 Worker + loopback 假模型
```
