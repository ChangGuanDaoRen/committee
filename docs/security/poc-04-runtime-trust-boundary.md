# POC-04 Runtime 信任边界

> 日期：2026-12-21
> 范围：POC-04「Runtime Adapter 与受控 Agent 执行」
> 状态：技术边界说明，**不是生产安全评估**

---

## 1. 保护什么

### 1.1 已由代码 + 测试保证

| 威胁 | 防护 | 测试 |
|---|---|---|
| 伪造 ActorContext 操作实例 | 模块私有 WeakSet + issuerBrand 绑定 | AB1, AB2 |
| 外部注入自定义认证器 | `isSystemAuthenticator` 品牌检查 | AB3, AB4 |
| 生产模式取得底层写服务 | `__internal` 只在 test_only 存在 | PA4, PA5 |
| 从包 API 自签身份 | 不导出 `issueActorContext` | PA1 |
| 无组织授权启动 Run | Organization Gate 先于一切 | RT2 |
| Runtime 能力不足仍启动 | Runtime Gate + Manifest 硬约束 | RP1–RP8 |
| 未注册/未启用 Adapter | Registry 按序检查 | RR3, RR4 |
| Adapter 身份不符 | `resolveForRun` 比对 identity | RR6 |
| Manifest 声称拥有原生工具 | `GATEWAY_ONLY_VIOLATION` | RM4, RM5 |
| unknown 能力被当成可用 | `hasCapability` 只认 `=== true` | RM3 |
| Runtime Gate 异常放行 | 异常转 deny | RP8 |
| Worker 绕过 Gateway 直接执行工具 | 模型只看到 1 个 proxy 工具 | MA1 |
| 原生工具/MCP 工具泄漏给模型 | 不传 createRuntime / HostService | MA1 |
| Worker 伪造 principalId | Parent 只用自己保存的上下文 | MA3, GP4 |
| 工具请求无 Run Proof | Adapter 校验 proof | MA2 |
| Run 结束后继续调工具 | `RUN_TERMINAL` 拒绝 | GP3 |
| 跨主体读 Run | 每次查询重新过组织门禁 | RT11 |
| 撤销 Mandate 后继续用 | 每次评估检查父链 | RT12 |
| 未知结果被伪装成 failed/completed | `outcome_unknown` 一等状态 | RT13, RT14 |
| Run 事件污染组织事实 | 三域物理分离 | RT6–RT8 |
| 事件被改写 | SQL 触发器禁 UPDATE/DELETE | RS3 |
| 事件顺序错乱 | `run_sequence` 连续 + 完整性检查 | RS2, RS15 |
| Artifact 被篡改 | 读取时校验 SHA-256 | 单元验证 |
| Artifact 路径穿越 | artifactId 白名单 + 路径越界检查 | 单元验证 |

---

## 2. 明确不保护什么

### 2.1 进程内任意代码执行（仍未解决）

**威胁**：同 Node.js 进程里有代码执行权的模块，可以：

- `import` 内部模块直接调用 `createOrganizationService` 绕过组织门禁
- 调用 `issueActorContext` 自签身份
- 直接操作 `store.appendEvents` 写任意组织事件

**为什么防不住**：`WeakSet` 与 brand 都是模块内闭包，任何能 `import` 该模块的代码都能调用其导出函数。这是 JavaScript 模块系统的性质。

`package.json` 的 `exports` 收敛**只降低误用概率**，不是安全边界。

**缓解方向**：跨进程边界（Server / Runtime 分离）、OS 级用户隔离、代码签名与加载白名单。

### 2.2 Worker 没有 OS 级沙箱（本阶段最大的真实缺口）

**威胁**：Worker 是独立子进程，但**没有**：

- 容器 / 命名空间隔离
- seccomp 或等价系统调用过滤
- 独立 OS 用户
- 文件系统白名单
- CPU / 内存 / 时间的硬上限

因此 Worker 进程理论上可以读写任意路径。

**当前的实际缓解**：Worker 只被传入一个 proxy 工具，模型看不见文件工具；Worker 的 `cwd` 指向 Committee 管理的 Run 目录。但这只是「模型层面」的限制，不是 OS 层面的强制。

**结论**：**在补上 Worker 隔离之前，不应把任何真实文件、Shell、MCP 或网络工具接入这条链路。**

### 2.3 真实 Root 身份

完全没有。`production_locked` 是唯一生产状态：无认证器、无 Adapter、所有命令拒绝。

### 2.4 真实工具

只有 `demo.read` / `demo.write` / `demo.process` 三个模拟工具，不碰文件系统、不起进程、不发网络请求。

### 2.5 真实模型

未接入真实模型凭据。`poc04:my-agent` 使用本机 loopback fixture。

### 2.6 跨进程与多节点

单机单 Writer。无分布式锁、无多节点一致性、无跨进程事件顺序保证。

### 2.7 审批人身份

`TestApprovalProvider` 不做审批人认证。

### 2.8 侧信道与时钟

错误码可能泄露「某 Run 是否存在」；未做时序攻击防护；`now` 可注入，生产时钟回拨未处理。

### 2.9 my-agent Resume

能力声明 `resume: false`。无法安全恢复「已派发但未确认」的模型请求。用重发请求冒充恢复会产生重复副作用，因此不做。

---

## 3. 信任边界图

```text
┌──────────────────────────────────────────────────────────────┐
│ Committee 主进程（信任边界内，但非隔离）                       │
│                                                               │
│  [公开 API: openCommittee]  ← 门禁在这里                      │
│      ├─ commands       （组织写，过 Organization Gate）        │
│      ├─ gateway        （工具，双门禁 + 审批 + Permit）        │
│      └─ runtime        （Run，双门禁 AND）                     │
│                                                               │
│  [内部模块]  ← 同进程代码可直接 import，绕过门禁               │
│                                                               │
│  runActorContexts（Parent 保存的 Run 身份，工具代理唯一来源）   │
└──────────────────────────────────────────────────────────────┘
        │                    │                     │
        ▼                    ▼                     ▼
   org.db            tool-journal.db         runtime.db
   组织事实            工具副作用             执行生命周期
   明文、无加密         明文、无加密           明文、无加密
   触发器挡 SQL 层      触发器挡 SQL 层        触发器挡 SQL 层
        │
        │ spawn(shell:false, 最小 env)
        ▼
┌──────────────────────────────────────────────────────────────┐
│ Bridge Worker 子进程（独立进程，但**无 OS 沙箱**）              │
│                                                               │
│  runtime = { tools: [committee_tool_invoke] }                 │
│  childRunManager = null                                       │
│  不调用 createRuntime / createHostService                     │
│                                                               │
│  → my-agent runCoordinator → Agent Loop → Model Client        │
│  → loopback fixture（测试）或真实模型（未配置）                 │
│                                                               │
│  工具请求 → Bridge → Parent proxy → Tool Gateway              │
└──────────────────────────────────────────────────────────────┘
```

**关键**：Worker 与 Parent 之间有进程边界与协议边界，但**没有 OS 级安全边界**。这条边界能防「模型误用工具」，不能防「Worker 进程被恶意代码控制」。

---

## 4. 使用建议

1. **不要**把 POC-04 当作生产执行平台部署。
2. **不要**在接入真实工具前跳过 Worker 隔离。
3. **可以**用它验证 Runtime 接入合同、Run 生命周期、Gateway-only 约束。
4. 接真实模型前，先做 `COMMITTEE_POC04_LIVE_MODEL=1` 的 smoke test，并确认密钥只由 my-agent 本地配置加载，不进 Bridge Protocol 与 Run Store。
