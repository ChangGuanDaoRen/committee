# 本地 Server 安全（POC-06）

> 状态：技术边界说明，不是生产安全评估

---

## 1. 保护什么

| 威胁 | 防护 | 测试 |
|---|---|---|
| 局域网/公网访问 | 只绑 `127.0.0.1`，非 loopback 直接抛错 | SV1, SV2 |
| DNS rebinding / Host 伪造 | Host Header 白名单 | SV3, SV4 |
| 跨站请求伪造 | Origin/Referer + CSRF Token 双校验 | SV5, SV6, SV7 |
| 会话劫持（XSS 读取 Cookie） | Cookie `HttpOnly` | SV8 |
| 跨站 Cookie 发送 | `SameSite=Strict` | SV8 |
| 登出后继续访问 | Session 撤销 | SV10 |
| 伪造身份 | 身份只来自 Session，body 字段被忽略 | SV12 |
| 路径穿越 | 解析后必须在 root 内 | SV13 |
| 隐藏文件 / 源映射泄漏 | 显式拒绝 | SV14 |
| Body 打爆内存 | 1 MB 上限 + destroy | SV15 |
| 非 JSON / 非法 JSON | 415 / 400 | SV16, SV17 |
| 错误信息泄漏 | 统一安全消息，5xx 不透露细节 | SV18 |
| 点击劫持 | `X-Frame-Options: DENY` + CSP `frame-ancestors 'none'` | SV19 |
| 外部资源加载 | CSP 全 `'self'` | SV20 |
| 暴力请求 | Rate Limit | SV21 |
| 生产模式误用 Demo | production_locked 无 Demo 身份 | SV22 |
| 内部对象泄漏 | 不暴露 `__internal` / `store` | SV23 |
| Demo 退出后残留 | `revokeAll` | SV24 |

---

## 2. 明确不保护什么

### 2.1 同进程任意代码执行（继承 POC-04/05）

同 Node 进程里有代码执行权的模块可以：

- 直接 `import` 内部模块绕过 HTTP 层与 Policy Gate
- 直接操作 SQLite
- 替换 Rule Registry 改变计票语义

**HTTP Server 不解决此问题。** 它是「通过浏览器误用」的防线，不是「进程内恶意代码」的防线。

### 2.2 无 TLS

只有 loopback 明文 HTTP。本机抓包可见内容。

### 2.3 无真实认证

`test_only` 模式的 Demo 身份是**完全合成**的，任何人只要知道别名就能登录（但只能操作临时工作区里的合成数据）。

`production_locked` 模式没有认证提供方，因此没有可用身份。

### 2.4 数据库文件级篡改

能写 `org.db` / `knowledge.db` 的人可以绕过触发器。

### 2.5 无静态加密

SQLite 与 Blob 均为明文。**不能把知识库当密码管理器。**

### 2.6 侧信道

错误码可能泄露「某对象是否存在」；未做时序攻击防护。

---

## 3. 信任边界

```text
┌─────────────────────────────────────────────┐
│ 浏览器（不可信输入源）                        │
└─────────────────────────────────────────────┘
              │ HTTP (loopback, 明文)
              ▼
┌─────────────────────────────────────────────┐
│ Node 进程（信任边界内，但非隔离）              │
│  Host 校验 → Session → Origin → CSRF         │
│  → API → Policy Gate → 领域服务              │
│                                              │
│  同进程代码可直接 import 内部模块（绕过一切）   │
└─────────────────────────────────────────────┘
              │
              ▼
   org.db / knowledge.db / runtime.db / tool-journal.db
   明文，触发器只挡 SQL 层
```

**边界在「浏览器」与「Node 进程」之间。** 进程内部没有隔离。

---

## 4. 使用建议

1. **不要**把 `ui:demo` 暴露到局域网或公网。
2. **不要**在有不可信代码的进程里加载本服务。
3. **可以**用它做本地演示、验收、开发调试。
4. 需要真实部署时，必须先补：真实认证、TLS、OS 级隔离、静态加密、进程外边界。
