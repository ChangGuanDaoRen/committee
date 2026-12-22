# ADR-028：`not_verified` 永远不等于 `ok`，且阻止生产就绪

- 状态：已实施（POC-08）
- 日期：2026-12-22

## 背景

POC-07 的 Security Posture 用硬编码常量填充（`rootEnrolled: false`、`apiBoundaryClean: true`），报告看起来像检测，实际什么都没查。

更危险的是：如果把「没验证过」显示成绿色，用户会以为系统已安全。

## 决策

1. 状态六态，明确区分 `ok` / `warn` / `fail` / `locked` / `not_applicable` / `not_verified`。
2. `computeReadinessFromChecks` 中，**任何 `not_verified` 都阻止 `production_ready`**——不看 `blocking` 标记。
3. 每项检查必须带 `evidence` 与 `checkedAt`。
4. UI 中 `not_verified` 用紫色徽章，与绿色 `ok` 明显区分。
5. 所有数据从真实运行时对象采集，不接受调用方传入「看起来正常」的常量。

## 理由

1. 把未验证标成非阻塞再判绿，是绕过 readiness 的最短路径。必须在计算层封死。
2. 硬编码的状态比没有状态更危险：它给出虚假信心。
3. 颜色区分是最后一道人工防线。

## 代价

- 本机环境永远无法达到 `production_ready`（Docker 缺失、Root 未注册、SQLite 未加密）。
- 每次 posture 采集需要真实打开 Store（有 I/O 成本）。

## 验证

- `tests/security/dynamic-posture.test.mjs`（32 项）：包括「非 blocking 的 not_verified 也阻止 production_ready」
- `DP32`：真实本机 posture 不声称 production_ready
