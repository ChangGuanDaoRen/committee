# POC-05 Governance 信任边界

> 日期：2026-12-21
> 范围：POC-05「组织治理、会议与决议」
> 状态：技术边界说明，**不是生产安全评估**

---

## 1. 保护什么

| 威胁 | 防护 | 测试 |
|---|---|---|
| 无授权创建会议 | Governance Policy Gate | GA3 |
| 伪造身份上下文 | 本实例认证器校验 | GA2 |
| 用职务名称获取治理权 | 权限只来自 Mandate | GA8 |
| 跨委员会操作 | Committee Scope 精确匹配 | GA5, GA6 |
| 撤销后继续操作 | 每次重新评估 Mandate | GA4 |
| 代别人签到 | principalId 必须与 Membership 一致 | GV7 |
| 重复签到 | attendance 主键 + 领域检查 | GV6 |
| 重复投票 | ballot 主键 + 领域检查 | GV18 |
| 未出席者投票 | attending 名单检查 | GV19 |
| 非冻结选举人投票 | eligible 名单检查 | GT8 |
| 客户端伪造票数 | tally 只接受 ballots | GT12 |
| 客户端伪造 tally 字段 | DecisionRecorded 由服务端计算 | GV23 |
| 表决后改提案 | status=voting 时拒绝 | GV12 |
| 一提案多决议 | decision 表唯一 + 领域检查 | GV22 |
| 一决议多 Mandate | basis_decision_id 部分唯一索引 | GV27 |
| 篡改授权范围 | 13 项逐字段比对 | GV26 |
| 未通过决议签发 Mandate | outcome 必须 adopted | GV25 |
| 纪要内容被改 | 批准前校验 contentHash | 单元验证 |
| 纪要引用假决议 | 引用必须存在且同会议 | GV33 |
| 会议未关就写纪要 | status 必须 closed | GV30 |
| 生产模式用候选规则 | 生产不装任何规则 | poc05 演示 [14] |
| active 规则被激活 | 注册时一律拒绝 | GR2 |

---

## 2. 明确不保护什么

### 2.1 进程内任意代码执行（继承 POC-04）

同 Node 进程里有代码执行权的模块可以：

- 直接调用 `createGovernanceService` 绕过 Policy Gate
- 替换 `ruleRegistry` 改变计票语义
- 直接 `store.appendEvents` 写入伪造的 `VoteCast`

**这是本阶段最大的技术限制**：计票的正确性依赖「规则注册表未被篡改」，而这只在「调用方通过公开 API 使用」时成立。

### 2.2 数据库文件级篡改

能写 `org.db` 的人可以绕过触发器直接改历史。

### 2.3 真实身份与真实组织

完全没有。`production_locked` 是唯一生产状态，且不装任何治理规则。

### 2.4 正式制度的合法性

本阶段的规则是 `candidate`，**不是法律意义上的制度**。即使测试全部通过，也不代表用户已批准该制度。

### 2.5 投票隐私

当前是公开记名票。`ballot` 投影记录了 `membership_id` 与 `choice`，任何有 `governance.vote.read` 权限的主体都能看到谁投了什么。

### 2.6 会议程序的完备性

- 没有动议附议、辩论、修正案逐条表决。
- 没有法定人数的动态调整。
- 没有会议主席的正式程序角色（主席只是普通成员 + 可能的 Mandate）。
- 没有会议延期 / 休会。

### 2.7 时间攻击

`now` 可注入。生产时钟回拨未处理。

---

## 3. 信任边界图

```text
┌──────────────────────────────────────────────────────────┐
│ Committee 主进程（信任边界内，但非隔离）                   │
│                                                           │
│  [committee.governance]  ← Governance Policy Gate 在这里   │
│      ├─ 身份校验（本实例认证器）                            │
│      ├─ 组织授权（evaluateOrganizationPolicy）             │
│      └─ Committee Scope 精确匹配                           │
│                                                           │
│  [内部模块]  ← 同进程代码可直接 import，绕过门禁            │
│      ├─ governance-service                                │
│      ├─ tally-engine                                      │
│      └─ rule-registry                                     │
└──────────────────────────────────────────────────────────┘
        │
        ▼
   org.db（组织事实，含会议/提案/表决/决议/纪要）
   明文、无加密
   触发器只挡 SQL 层 UPDATE/DELETE
```

**边界在「公开 API」与「内部模块」之间。** 这条边界只对「通过 API 使用」的消费者有效。

---

## 4. 使用建议

1. **不要**把候选规则当成正式制度对外宣称。
2. **不要**在有不可信代码的进程里加载本模块。
3. **可以**用它验证治理模型、测试规则逻辑、作为 POC-06 的基础。
4. 引入正式制度前，必须先取得用户对法定人数、通过门槛、弃权、平票、秘密投票等事项的明确批准。
