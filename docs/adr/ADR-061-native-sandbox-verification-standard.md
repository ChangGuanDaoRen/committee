# ADR-061：原生沙箱的验证标准（未验证即不开放）

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

只要任一关键判据为 `unknown` 或 `fail`，就不得把原生沙箱标为 `verified`。
当前状态 `partially_verified`（3 项实测 / 7 项未验证）；
`native_windows_sandbox_readiness` 作为阻塞维度，生产 Runtime 继续 fail-closed。

## 理由

启动成功 ≠ 隔离成立。把「能跑」当「安全」会让边界变成口号。
