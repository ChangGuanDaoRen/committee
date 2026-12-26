# ADR-152：Tool Result Evidence Binding

## 状态
Accepted（POC-12.8）

## 决策
Tool Journal 读取投影 `rowToInvocation()` 从真实持久化 `result_json` 用 Canonical JSON 重算 `resultHash` 并生成唯一 `resultRef = tool-result:<invocationId>:<hash16>` 与 `resultState`（available/missing/unknown/no_result）；Projection Rebuild 后保持一致，原始结果正文不进入公开 Evidence Snapshot。

Evidence Digest 覆盖 Invocation ID、Run ID、Tool ID、Outcome、Authorization Decision Ref、Permit ID、Permit Consumed、Request Fingerprint、Result Ref/Hash、Started/Finished。移除 `list.length >= 1000` 的错误截断推断，真实截断由读取合同显式声明。
