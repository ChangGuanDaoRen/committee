# Knowledge WorkPackage 安全说明（POC-11）

> 最后核实：2026-12-23

## 1. 权限来源

- 所有 work 操作经 Knowledge Policy Gate：`knowledge.work.read/create/manage`
- 项目归属不是授权；来源必须显式列入 `allowedSourceIds` 才能进上下文

## 2. 数据最小化

存储：workId / projectId / committeeId / title / objective / 状态 / allowedSourceIds /
manifest 引用 / run-artifact-proposal 链接 / 审计事件。
**不存**：Vault 正文、绝对路径、凭据、模型密钥。

## 3. 不可变与可追溯

- work_event 只追加（触发器禁止 UPDATE/DELETE）
- Context Manifest 每次新建（旧清单保留），带 manifestHash
- 状态转移全部记事件（含 actorRef）

## 4. 完成与不确定状态

- 非终态 Run 阻止 submitForReview
- `outcome_unknown` 阻止 submitForReview（必须人工核实）
- complete 需要 artifact 或 proposal

## 5. 写入路径

工作成果只能：
1. 写 `98-Agent-Drafts/`（Draft，不覆盖已有文件）
2. 通过提案 + 审批 + CAS 修改已有笔记
不提供删除/移动/重命名。
