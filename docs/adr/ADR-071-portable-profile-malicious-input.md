# ADR-071：Portable Profile 的恶意输入防护

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

`validateProfile(profile, { rawSize })` 强制：256KB 上限、深度 ≤ 8、
来源/项目 ≤ 200、字符串 ≤ 512、无控制字符、sourceId/projectId 不重复、
capabilities 仅允许已知布尔键、documentPatterns 禁止绝对路径与 `..`、
递归拒绝 `__proto__`/`constructor`/`prototype`。
导入 CLI：先大小检查、原子写入（tmp+rename）、旧配置备份、失败回滚。

## 理由

Profile 来自其他设备（不可信文件）。无上限的 JSON 会造成 DoS 或原型污染；
写配置必须有回滚，导入失败不得破坏原有配置。
