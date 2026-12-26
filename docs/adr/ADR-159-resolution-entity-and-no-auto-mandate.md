# ADR-159：Formal Resolution Entity Without Implicit Mandate

## 状态
Accepted（POC-13）

## 决策
正式决议（Resolution）作为独立实体写入 Org Event Store（`ResolutionIssued`、`ResolutionSuperseded`）：
- 只能由 `outcome=adopted` 的 Decision 签发；同一 Decision 只允许一份有效 Resolution；更正用 `supersedesResolutionId` 生成新版本并把旧版置 `superseded`；内容 Hash 覆盖 decision/committee/meeting/proposal/title/body/version。
- Resolution 不自动签发 Mandate。`MandateIssued` 新增可选 `basisResolutionId`，只作为来源引用：必须存在、`issued`、同委员会，并与 `basisDecisionId` 一致；仍须显式 `issueMandate` 与原有完整策略校验。
- WorkPackage 可引用 `resolutionId` / `agendaItemId` / `mandateId`，要求同委员会、Resolution `issued`、Mandate `active` 且有效期内、Resolution 与 AgendaItem 同会议；历史工作包保持空引用。

## 理由
Decision 是表决结果，Resolution 是组织正式文书，Mandate 是授权事实；三者语义不同。自动把决议转为授权会绕过 Mandate 的显式签发、风险约束与审计链。
