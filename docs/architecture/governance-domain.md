# Governance 领域架构（POC-05）

> 状态：已实现（POC-05）
> 范围：技术架构说明，不涉及正式制度决定

---

## 1. 分层

```text
公开 API（committee.governance）
        │
        ▼
Governance Policy Gate        ← 身份 + 组织授权 + Committee Scope
        │
        ▼
Governance Domain Service     ← 状态机 + 不变量 + 事件追加
        │
        ├──▶ Rule Registry    ← 只读、版本化、指纹化
        ├──▶ Tally Engine     ← 纯函数，票数只由选票决定
        └──▶ Governance Invariants
        │
        ▼
Org Store（事件流 + 投影）     ← 唯一权威历史
```

---

## 2. 模块职责

| 文件 | 职责 | 禁止 |
|---|---|---|
| `governance-errors.mjs` | 40+ 稳定错误码 | 抛裸 Error |
| `governance-events.mjs` | 15 类事件 + 严格 payload 校验 | 接受未知字段 |
| `governance-invariants.mjs` | 跨实体规则（Hash、名单、状态转换、依据比对） | 读写数据库 |
| `governance-service.mjs` | 领域命令编排 | 绕过 Policy Gate |
| `policy/governance-rule-schema.mjs` | RuleSet 校验 + 指纹 | 接受表达式 |
| `policy/candidate-simple-majority-v1.mjs` | 候选规则常量 | 标记为 active |
| `policy/tally-engine.mjs` | 纯函数计票 | 读时钟、读数据库、接受外部 tally |
| `policy/governance-rule-registry.mjs` | 只读注册表 | 原地覆盖规则 |
| `authorization/governance-policy-gate.mjs` | 授权门禁 | 自造身份体系 |

---

## 3. 状态机

### 3.1 Meeting

```text
scheduled ──open──▶ open ──close──▶ closed
    │
    └──cancel──▶ cancelled
```

终态 `closed` / `cancelled` 不可再转换。

### 3.2 Proposal

```text
submitted ──openVote──▶ voting ──closeVote──▶ decided
    │
    ├──withdraw──▶ withdrawn
    └──defer─────▶ deferred
```

`voting` / `decided` 状态下禁止修订与撤回。

### 3.3 Vote

```text
open ──close──▶ closed
```

`closed` 后禁止继续投票。

---

## 4. 事件 → 投影映射

| 事件 | 影响的投影 |
|---|---|
| `MeetingScheduled` | meeting（insert, status=scheduled） |
| `MeetingOpened` | meeting（status=open, electorate, hash） |
| `MeetingAttendanceRecorded` | attendance（insert） |
| `MeetingClosed` | meeting（status=closed） |
| `MeetingCancelled` | meeting（status=cancelled） |
| `ProposalSubmitted` | proposal（insert, revision=1） |
| `ProposalAmended` | proposal（revision+1, title/desc/intent） |
| `ProposalWithdrawn` | proposal（status=withdrawn） |
| `ProposalDeferred` | proposal（status=deferred） |
| `VoteOpened` | vote（insert）+ proposal（status=voting） |
| `VoteCast` | ballot（insert） |
| `VoteClosed` | vote（status=closed, tally） |
| `DecisionRecorded` | decision（insert）+ proposal（status=decided） |
| `MeetingMinutesDrafted` | minutes（insert, status=draft） |
| `MeetingMinutesApproved` | minutes（status=approved） |

`deriveProjectionRows` 是唯一派生逻辑，Db 与 Memory 两个 applier 共用。

---

## 5. 关键不变量

| 不变量 | 保证方式 |
|---|---|
| 一人一票 | ballot 主键 `(vote_id, membership_id)` + 领域检查 |
| 只有出席者能投票 | castVote 检查 attending 名单 + tally 二次检查 |
| 只有冻结选举人能投票 | castVote 检查 eligible 名单 + tally 二次检查 |
| 票数由事件决定 | tally 只接受 ballots 数组 |
| 一提案一决议 | decision 表 `proposal_id UNIQUE` + 领域检查 |
| 一决议一 Mandate | mandate 表 `basis_decision_id` 部分唯一索引 |
| 会议冻结名单不变 | electorate 只在 MeetingOpened 写入一次 |
| 纪要内容不被篡改 | 批准前校验 contentHash |
| 跨委员会不可引用 | 每个操作检查 committeeId 一致 |

---

## 6. 原子性

**`VoteClosed` + `DecisionRecorded` 必须同批提交**：

```js
appendMany([voteClosedEvent, decisionRecordedEvent], { expectedRevision: snapshot.revision });
```

若拆成两次提交，中途失败会留下「表决已关但无决议」的半完成状态，违反「一提案一决议」。

---

## 7. 扩展点

本阶段保留但未实现：

- 决议撤销 / 更正（需要新的制度事件，不是修改 Decision）。
- 多轮表决（需要放宽 `maxVoteOpeningsPerProposal`）。
- 秘密投票（需要选票匿名化设计，与当前公开记名票不兼容）。
- 代理投票（需要代理关系实体与委托链）。
- 会议纪要的正式批准流程（当前只需一条 Mandate）。
