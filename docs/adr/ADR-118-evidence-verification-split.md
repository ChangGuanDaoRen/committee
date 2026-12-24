# ADR-118：Runtime Evidence 验证级别拆分

- 状态：已实施（POC-12.2）
- 日期：2026-12-24

`launcher-reported` 不等于 Parent 独立验证 Worker Token/SID/Job。当前
`workerTokenVerified=false`、`jobMembershipVerified=false`，
`external_runtime_execution_readiness` 保持 `os_isolation_unverified`。
