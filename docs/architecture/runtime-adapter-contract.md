# Runtime Adapter 合同（POC-04，POC-12.3 更新）

> POC-12.3：默认 Agent 执行引擎已改为 Committee Native Agent Engine（`src/agent-engine/`）；Runtime Adapter 仍负责隔离环境与生命周期，不再接入 my-agent。

> 状态：已实现（POC-04）
> 适用范围：技术合同，不涉及组织制度
> 版本：protocolVersion = 1

---

## 1. 定位

Runtime Adapter 是 **Committee 与执行引擎之间的唯一接入边界**。

它回答一个问题：**如何在不放弃组织权威的前提下，把一次执行委托给外部运行时？**

不回答的问题：谁有权力启动执行（Organization Policy Gate）、执行中能不能用工具（Tool Gateway）。

---

## 2. 权责划分

| 职责 | 归属 |
|---|---|
| 谁可以创建 Run | Committee |
| Run 可以使用哪个 Runtime | Committee（Registry + Runtime Gate） |
| Runtime 可以请求哪些工具 | Committee（Tool Gateway 每次重新授权） |
| 模型执行与会话上下文 | Runtime |
| 组织权力与 Mandate | Committee（Runtime 完全不参与） |
| 工具副作用 | Tool Gateway（唯一入口） |

**Runtime 不具有组织权力。** 它不签发 Mandate、不产生组织事实、不决定调用者身份、不直接执行工具。

---

## 3. 方法合同

### 3.1 必需方法

| 方法 | 语义 | 禁止 |
|---|---|---|
| `describeCapabilities()` | 返回 Manifest | 声明未实现的能力 |
| `attestIdentity()` | 返回身份证明 | 声称未经验证的身份 |
| `prepare(ctx)` | 校验配置/资源/身份 | 调用模型、执行工具 |
| `startRun(req)` | 幂等启动 | 同 runId 重复启动 |
| `cancelRun(req)` | 请求取消 | 未确认就声称已取消 |
| `getResult(runId)` | 返回结构化结果 | 未完成就返回结果 |
| `inspectRun(runId)` | 只读检查 | 修改状态 |
| `streamEvents(runId, opts)` | 返回有序事件 | 伪造事件顺序 |
| `collectArtifacts(runId)` | 返回校验过的 ArtifactRef | 返回未校验内容 |
| `estimateCost(runId)` | 估算成本 | 无可靠价格时猜数字 |
| `close()` | 释放自身资源 | 关闭调用者拥有的共享资源 |

### 3.2 可选方法

`resumeRun(request)`：不支持时必须返回 `RUNTIME_CAPABILITY_UNSUPPORTED`，**不得**用「重新发一次请求」冒充恢复。

---

## 4. 参数边界

Adapter 参数中**不得出现**：

```text
Org Store / DatabaseSync / 原始 Mandate 写对象 / Root 私钥 /
Tool Journal 句柄 / Run Store 句柄 / API Key 明文
```

运行时由 `assertCleanInvocationContext` 强制检查，命中即抛 `RUNTIME_CONTRACT_VIOLATION`。

InvocationContext 只含：

```js
{
  runId, principalId, membershipId, committeeId,
  mandateIds, organizationRevision, policyVersion,
  adapterId, requestFingerprint,
  issuedAt, expiresAt
}
```

这些字段全部来自 Parent 的可信数据。Runtime 不能决定其中任何一个。

---

## 5. Capability Manifest

```js
{
  adapterId, adapterVersion, runtimeName, runtimeVersion,
  protocolVersion,
  capabilities: {
    textGeneration, streaming, cancellation, resume, inspect,
    artifactCollection, costReporting,
    gatewayProxyOnly, nativeTools, directFileAccessTools,
    directProcessExecution, mcpTools, networkTools
  }
}
```

### 5.1 三态值

`true` / `false` / `'unknown'`。

**`unknown` 不等于 `true`。** `hasCapability` 只在 `=== true` 时返回 true。这是 fail-closed 的核心：无法确认的能力不能当作可用。

### 5.2 缺失默认

未声明的能力默认为 `false`（不是 `unknown`，更不是 `true`）。

### 5.3 硬约束

| 能力 | 要求 |
|---|---|
| `nativeTools` | 必须 false |
| `directFileAccessTools` | 必须 false |
| `directProcessExecution` | 必须 false |
| `mcpTools` | 必须 false |
| `networkTools` | 必须 false |
| `gatewayProxyOnly` | **必须 true** |

违反任一项，`validateManifest` 直接抛 `RUNTIME_GATEWAY_ONLY_VIOLATION`。

---

## 6. 事件合同

Adapter 事件经 `normalizeAdapterEvent` 标准化后写入 Run Store。

```js
{
  eventId, eventVersion, adapterId, adapterVersion,
  runId, externalRunId, sequence, occurredAt,
  kind, status, correlationId, payload
}
```

`kind` 取值：`accepted` / `started` / `progress` / `output_delta` / `tool_requested` / `tool_completed` / `waiting` / `resumed` / `completed` / `failed` / `cancelled` / `outcome_unknown`。

`sequence` 必须为正整数且递增。

`output_delta` 不逐条入 Run Store（会撑爆事件表），只入 progress 摘要；完整输出走 Artifact。

### 6.1 脱敏

`payload` 经递归脱敏，剥离：

```text
apiKey / token / secret / password / cookie / authorization /
privateKey / credential / env / environment /
reasoning / thinking / chainOfThought
```

字符串截断到 2000 字符，数组最多 200 项，嵌套深度上限 6。

---

## 7. 失败语义

| 情形 | 必须返回 | 不得返回 |
|---|---|---|
| 未注册 | `RUNTIME_ADAPTER_NOT_FOUND` | 通用错误 |
| 未启用 | `RUNTIME_ADAPTER_DISABLED` | 通用错误 |
| 身份不符 | `RUNTIME_ADAPTER_IDENTITY_UNTRUSTED` | 继续启动 |
| Manifest 非法 | `RUNTIME_MANIFEST_INVALID` | 部分接受 |
| 能力不支持 | `RUNTIME_CAPABILITY_UNSUPPORTED` | 假装支持 |
| 启动结果未知 | `RUNTIME_OUTCOME_UNKNOWN` | `failed` |
| 取消未确认 | 保持 `cancelling` | `cancelled` |

**进程退出、超时、连接断开都不能自动等价于 `failed` 或 `cancelled`。**

---

## 8. 新增 Adapter 的检查清单

1. 实现 11 个必需方法（`validateAdapterContract` 返回 `ok: true`）。
2. Manifest 通过 `validateManifest`（含硬约束）。
3. 声明 `gatewayProxyOnly: true` 与全部原生能力 `false`。
4. 不支持的能力明确声明 `false` 或 `'unknown'`，不要声明 `true`。
5. `prepare` 不产生副作用。
6. `startRun` 对同 runId 幂等。
7. 不确定的结果返回 `outcome_unknown` 语义，不猜。
8. `close` 只释放自己的资源。
9. 写合同测试（参考 `tests/runtime/contracts-and-policy.test.mjs`）。
10. 如果接入真实进程，写跨进程测试（参考 `tests/runtime/controlled-worker-adapter.test.mjs`）。
