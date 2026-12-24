# ADR-080：沙箱状态必须来自证据文件，禁止硬编码 PASS

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

`windows-sandbox-status.mjs` 不再包含任何硬编码 `true` 判据。它读取
`temp/sandbox-evidence/sandbox-evidence.json`，并校验：

1. `platform === 'win32'`
2. `sourceHash` 与当前 launcher + probe 源码一致
3. 二进制存在且 SHA-256 匹配
4. `generatedAt` 不超过 `maxAgeDays`（默认 7 天）

任一项失败 → 所有判据 `unknown`，`readiness` 不会是 `verified`。

## 理由

POC-11.1 把 7 个布尔值写死在源码里，无法区分类「源码存在」「编译成功」
「测试执行成功」「安全判据通过」。证据链把四者分开，并让旧 PASS 随代码变更自动失效。
