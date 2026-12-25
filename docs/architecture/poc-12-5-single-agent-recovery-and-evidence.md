# POC-12.5 单 Agent 恢复与证据架构

## 1. 上下文权威

```
Run 投影 + Org Snapshot + WorkPackage Manifest + Knowledge Source Service
  → AgentContextResolver（身份/Membership/Mandate/Manifest/来源重读+重算Hash/Tool/EngineBuild/Budget/Deadline）
  → 深层冻结 Launch Context + ContextSnapshotHash
  → Controlled Worker（只持有只读快照）
```

## 2. 请求与派发

```
requestRun: 指纹（白名单业务字段） → 事务内 Admission + Request ID 冲突比较 → RunRequested + Outbox
dispatchRun: 唯一 Outbox 校验 → claimed → dispatching → delivered | outcome_unknown
```

## 3. Model Turn 与恢复

```
before_model_request (unsettled)
  → model response
  → agent_action_snapshot + action_persisted Checkpoint (pendingAction)
  → apply action
      ├ final → completed
      ├ tool_call → before_tool_call Checkpoint → Tool Gateway/Journal
      │              → after_tool_result Checkpoint → 下一轮
      └ continue → after_continue Checkpoint
```

恢复：`CheckpointManager.restoreSession()` 校验 Build/Deadline/Hash/身份/Model Turn/Ledger/
Journal/Context 事实；`resumeFrom.pendingAction` 交给 Agent Loop；Tool 先经 Journal 对账。

## 4. 成果证据

```
finalizeEvidence (async)
  → 重新授权来源 → Knowledge Source Service / Obsidian CLI → 正文 SHA-256 vs Manifest
  → Artifact 实际 Hash/大小 → Run 身份/Engine Build → Tool Journal → Criteria
  → work_evidence_snapshot (append-only) + Evidence Hash（稳定事实）
submitReview / complete：重新 finalize → 与 Review 绑定 Hash 比较 → 事务提交
```

## 5. Bundle 完整性

`ENGINE_FILES` 唯一清单 → 安装校验（lstat/无链接/无穿越/无额外文件/Hash）→
`installed-engine-manifest.json` → Worker 启动前重算并核对 Parent `engineAgentFilesHash`。
