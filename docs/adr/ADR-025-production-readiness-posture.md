# ADR-025：生产就绪由运行时探测决定，不由测试通过决定

- 状态：已实施（POC-07）
- 日期：2026-12-21

## 背景

「所有单元测试通过」常被误当成「可以生产」。但测试通过不代表 Root 已初始化、
Sandbox 已验证、数据已加密、正式规则已批准。

## 决策

1. 建立 Security Posture：7 个分类的运行时检查。
2. Readiness 严格计算：
   - blocking `fail` → 最多 `partially_hardened`
   - blocking `locked` → 最多 `security_ready_for_review`
   - 有 `warn` → `partially_hardened`
   - 全 ok → 才可能 `production_ready`
3. `production_ready` 需要：Root 已初始化、Sandbox 已验证、数据保护满足、
   恢复已验证、正式规则已批准、无高危问题、无不受控工具入口。
4. Posture 不显示密钥、不显示完整绝对路径、不允许 UI 跳过检查。

## 理由

1. 伪造生产就绪比没有检查更危险——会让人误以为可以放真实数据。
2. 锁定项（Root/规则/导入）必须显式出现在报告里，而不是被「测试全绿」掩盖。

## 代价

- 本阶段永远无法达到 `production_ready`（Root 未初始化是设计上的锁定）。
- 需要持续维护检查项。

## 验证

- `SP1`–`SP20`：默认不声称就绪、ROOT NOT ENROLLED、无隔离为 fail、
  正式规则未激活、SQLite 未加密、readiness 规则、不含密钥与路径
- 本机实测：`partially_hardened`、10 项阻塞、`production_ready=false`
