# ADR-150：Evidence Completeness and Stable Digest

## 状态
Accepted（POC-12.7）

## 决策
Model Evidence 查询区分 `available`（查询成功且可能无记录）、`unavailable`（Store/查询失败）与 `toolEvidenceTruncated`；异常绝不转为空数组，`modelEvidenceStatus`/`toolEvidenceStatus` 进入 Evidence Snapshot 与稳定 Digest，依赖证据的必需验收条件 fail-closed。

稳定 Evidence Digest 使用 Canonical JSON 与确定性排序，覆盖：Source 授权与 Hash、Artifact 实际 Hash/Size、Run 身份与终态、Tool Invocation（授权 Decision/Permit/Consumed、Result Ref/Hash、Started/Settled/Outcome）、Model Request（Provider/Dispatch/Settlement/Provider Result/Usage/Response Ref/Hash/Action Snapshot Ref/Action Hash/Engine Build）、Criteria 定义与非人工评估。排除易变的 `finalizedAt` 与随机 Verification ID；Manual Review 状态仍不进入技术 Evidence Hash。

Evidence Snapshot + Snapshot Hash + Finalization Event 保持 Work Store 单事务；跨 Store 事实不声称单一 ACID 事务，只记录各来源读取可用性与验证结果。
