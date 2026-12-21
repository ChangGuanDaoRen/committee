# ADR-007：Run Proof 只绑定进程与 Run，不代表组织授权

- 状态：已实施（POC-04）
- 日期：2026-12-21
- 范围：技术决策

## 背景

Worker 需要向 Parent 证明「我属于这个 Run」，否则任意进程都能发工具请求。

## 决策

**Run Proof 只做三件事**：证明进程属于该 Run、短期有效、一次性失效。它**不是**授权凭证。

- 32 字节随机明文，Parent 只存 SHA-256。
- 用 `timingSafeEqual` 比较。
- 绑定 `runId` / `workerId` / 有效期（默认 30 分钟）。
- Run 结束、取消、撤销后失效。
- 日志与投影不保存明文。

## 理由

1. 若把 Proof 当授权凭证，它就会变成「长期 Token」，一旦泄露即可越权。
2. 组织授权的唯一来源是 Mandate。工具调用必须每次重新过 Tool Gateway。
3. Proof 泄露的最坏后果是「伪造该 Run 的工具请求」，而工具请求仍要过双门禁，因此危害有界。

## 代价

- 每次工具调用都要带 Proof 并校验。
- Proof 失效后 Worker 无法再发请求（这是期望行为）。

## 验证

- `MA2`：工具请求必须带 Run Proof。
- `GP3`：Run 终态后工具调用被拒。
- 单元验证：错误 Proof 抛 `RUNTIME_PROOF_INVALID`。
