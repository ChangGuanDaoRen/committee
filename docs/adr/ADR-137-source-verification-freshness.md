# ADR-137：来源验证新鲜度语义

## 状态
Accepted（POC-12.5）

## 决策
- 来源验证是时间点事实：`verifiedAt` + `actualHash` 只在该次 finalize 有效。
- 任何 Review / Complete 都必须重新读取来源并重算 Hash，不允许读取历史事件作为当前证明。
- 来源正文 Hash 必须由 Parent 对实际返回内容计算；Adapter 返回的 `contentHash` 仅作一致性
  交叉校验，不一致按 `RUNTIME_CONTEXT_SOURCE_UNVERIFIED` / `WORK_SOURCE_UNVERIFIED` 处理。
- 来源变化后：旧 Context Manifest 失效，旧 Run 不被视为使用新内容执行，需要重新准备
  WorkPackage Context、重新执行并重新生成 Evidence 与 Independent Review。

## 后果
来源漂移不会被静默接受；WorkPackage 完成必须绑定当前来源事实。
