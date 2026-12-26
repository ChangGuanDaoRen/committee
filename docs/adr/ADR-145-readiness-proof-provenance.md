# ADR-145：Readiness Proof Provenance

## 状态
Accepted（POC-12.6）

## 决策
Readiness 不得接受调用者提供的 `checkpointRecoveryVerified` 等布尔证明。每个维度由可信事实计算：
Engine Registry 存在、Session/Event/Action Snapshot 证据、Store 完整性、Checkpoint Evidence、
Context/Work Evidence Finalization、Runtime Integration Evidence。

`checkpoint_recovery_readiness` 仅有 Checkpoint 时显示 `evidence_available`；真实恢复验证来自可核验的
测试/运行证据，不由调用者输入。`production_readiness` 在真实 Root/治理/Vault/模型/加密/跨机器验证
未完成前恒为 `not_ready`。
