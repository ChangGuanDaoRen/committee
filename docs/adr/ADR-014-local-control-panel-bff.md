# ADR-014：本地控制台采用 BFF 模式，UI 不直接访问数据层

- 状态：已实施（POC-06）
- 日期：2026-12-21
- 范围：技术决策

## 背景

要给 Committee 做本地可视化操作。可选路径：

1. 前端直接连 SQLite / 领域服务。
2. 前端调 JSON API，API 后端调公开领域 API。
3. 引入服务端渲染框架。

## 决策

**采用 BFF（Backend for Frontend）：浏览器只调本地 JSON API，API 层只调 Committee 公开 API。**

- 浏览器不持有任何数据库句柄
- API 层不使用 `__internal`
- 身份只来自服务端 Session 的 ActorContext
- 前端零第三方依赖（原生 ESM + 原生 CSS）

## 理由

1. **授权不能被前端绕过**：如果前端直连数据层，隐藏按钮就变成了唯一防线。
2. **公开 API 是唯一合同**：POC-03/05 的 Policy Gate 已经在公开 API 上，绕过去等于放弃全部授权。
3. **零依赖可审计**：无框架、无构建步骤，任何人可以直接读源码。
4. **BFF 可加安全层**：Host/Origin/CSRF/Rate Limit 只能在这一层做。

## 代价

- 需要写 22 个 API 端点（而不是让前端直接用 SDK）。
- 前端没有框架辅助，DOM 操作代码较多。
- 每个新能力都要同时改 API 与前端。

## 替代方案

| 方案 | 否决理由 |
|---|---|
| 前端直连 SQLite | 授权形同虚设 |
| 引入 Express/Next.js | 违反零第三方运行时依赖约束 |
| 服务端渲染 | 增加复杂度，对本地单用户无收益 |

## 验证

- `SV12`：body 里的 principalId 不被采纳
- `SV23`：API 不暴露 `__internal` / `store`
- `UI12`：18 个端点登录后全部 200
- `UI2`：前端无 innerHTML
