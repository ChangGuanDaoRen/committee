# 本地控制台架构（POC-06）

> 状态：已实现（POC-06）

---

## 1. 分层

```text
浏览器（原生 ESM + 原生 CSS，无框架）
    │  fetch + credentials: same-origin + X-CSRF-Token
    ▼
Local HTTP Server（只绑 127.0.0.1）
    │  Host 校验 → 路由 → 静态服务
    ▼
Router（Session → Origin → CSRF → Rate Limit）
    │
    ▼
API 层（身份只来自 Session 的 ActorContext）
    │
    ▼
Committee 公开 API（queries / governance / knowledge / runtime）
    │
    ▼
各领域 Policy Gate（Organization / Governance / Knowledge）
```

**关键：UI 不直接访问 SQLite，不绕过公开 API，不接受前端传入身份。**

---

## 2. 模块

| 文件 | 职责 |
|---|---|
| `http-errors.mjs` | 统一错误响应，不泄漏内部细节 |
| `http-security.mjs` | Host / Origin / CSRF / 安全头 / Body 限制 / 限流 |
| `session-registry.mjs` | 进程内 Session，Demo 别名映射 |
| `static-server.mjs` | 静态服务，路径穿越防护，扩展名白名单 |
| `http-server.mjs` | loopback 绑定，Host 校验 |
| `router.mjs` | 22 个端点，写请求三重校验，领域错误映射 |
| `api/index-api.mjs` | 数据查询与过滤，按可见委员会限制 |
| `app.mjs` | 装配 |

---

## 3. 身份流

```text
1. 浏览器 POST /api/v1/session { persona: 'organizer-demo' }
2. 服务端查固定别名表 → principalId
3. committee.authenticator.authenticate(principalId) → ActorContext
4. 生成 sessionId（32 字节随机）+ CSRF Token
5. 返回 HttpOnly; SameSite=Strict Cookie + CSRF Token（响应体）
6. 后续写请求：Cookie(sessionId) + X-CSRF-Token
7. 服务端：Session → ActorContext → 领域 API → Policy Gate
```

**浏览器永远拿不到 ActorContext 本体，也永远不能提交任意 principalId。**

---

## 4. 数据过滤策略

所有列表查询都按「当前主体的可见委员会」过滤：

```js
const visibleIds = new Set(
  memberships.filter(m => m.principal_id === actor.principalId && m.status === 'active')
             .map(m => m.committee_id)
);
```

Dashboard 的每个计数都限制在 `visibleIds` 内 —— **不通过总数泄漏隐藏数据**。

Run 与 Tool Invocation 只返回该主体自己的记录。

---

## 5. 模式隔离

| 模式 | Demo 身份 | Adapter | 候选规则 | `__internal` | 写操作 |
|---|---|---|---|---|---|
| `production_locked` | 无 | 无 | 无 | 不存在 | 全部拒绝 |
| `test_only` | 4 个固定别名 | Fake | 1 个 candidate | 存在 | 按授权 |

模式由 `openCommittee({ mode })` 决定，不是环境变量开关。

---

## 6. XSS 防护

`dom.mjs` 只提供 `el()` / `replace()` / `clear()`，全部走 `textContent` 或 `createTextNode`。

**不提供 innerHTML 封装。** UI2 测试静态扫描全项目，断言无 `.innerHTML` / `insertAdjacentHTML`。

CSP 进一步限制：`script-src 'self'`，无 `unsafe-inline`，无外部源。

---

## 7. 静态资源

- 扩展名白名单：`html` / `css` / `js` / `mjs` / `svg` / `png` / `jpg` / `jpeg` / `webp` / `ico` / `json` / `woff2`
- 拒绝隐藏文件（`.git` 等）与 `.map`
- 不做目录列表
- 解析后必须落在 `public/` 内

---

## 8. 已知限制

1. **同进程任意代码执行**：HTTP Server 不解决此问题。同进程代码可直接 import 内部模块绕过门禁。
2. **无 TLS**：仅 loopback 明文 HTTP。
3. **Session 无持久化**：进程重启后全部失效（这是期望行为）。
4. **无多用户并发控制**：单进程单 Writer。
5. **前端无构建步骤**：适合原型，不适合大型应用。
