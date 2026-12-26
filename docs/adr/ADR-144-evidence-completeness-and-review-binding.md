# ADR-144：Evidence Completeness and Review Binding

## 状态
Accepted（POC-12.6）

## 决策
Review 前统一检查 Source（Manifest 有效、全部来源重新读取并 Hash 匹配）、Artifact（存在/可读/实际
Hash/Size）、Run（存在/终态/身份/Committee/Engine Build/无 outcome_unknown）、Tool Journal（完整、
无静默截断、Invocation/Run 关联、UNKNOWN 不算成功）、Model Request（Request/Turn/Dispatch/Settlement/
Response/Action Ref 可追溯）；必需证据不可用则拒绝 Review。

Review 绑定 Criteria Definition Snapshot 与稳定 Evidence Snapshot Hash；COMPLETE 前再次执行实时
Finalization。Manual Review 状态不进入技术 Evidence Hash；技术证据变化仍使旧 Review Stale。
Reviewer Membership 撤销后旧 Review 不能用于完成。
