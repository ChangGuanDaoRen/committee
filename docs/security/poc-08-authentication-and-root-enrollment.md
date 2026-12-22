# POC-08：认证与 Root Enrollment 安全说明

> 状态：**已实现并通过真实 WebAuthn 测试；Root 未注册**
> 最后核实：2026-12-22

---

## 1. 威胁模型

| 威胁 | 防护 | 证据 |
|---|---|---|
| 伪造 ActorContext | 模块私有 WeakSet + 认证器实例品牌 | `AB1`–`AB5` |
| 请求体伪造 principalId | 身份只来自服务端 Session | `PA5b`、`api-boundary` |
| Challenge 重放 | 一次性消费（`consumed_at IS NULL` + changes 检查） | `WA15` |
| 过期 Challenge | TTL + `expires_at_ms` 校验 | `WA17` |
| 错误 Origin | 精确白名单，拒绝尾斜杠/端口/协议差异 | `WA1`、`WA16` |
| 错误 RP ID | 精确字符串匹配 | `WA2` |
| 签名伪造 | `@simplewebauthn/server` 真实验签 | `WA14` |
| 凭据克隆 | 签名计数器单调递增 | `WA29` |
| 会话固定 | 登录后签发全新随机 sessionId | `WA12` |
| 会话泄漏 | 只存 SHA-256；列表只返回 hash 前缀 | `WA22`、`WA23` |
| 暴力破解 | 失败限速 + 锁定 | `WA26` |
| 凭据被盗后长期有效 | 撤销凭据连带撤销会话 | `WA24` |
| Root 被重复注册 | 一次性，成功后永久关闭 | `WA6` |

---

## 2. Root Enrollment 流程

```
1. node scripts/root-enroll.mjs status
   → 显示 NOT ENROLLED

2. node scripts/root-enroll.mjs begin --origin http://localhost:7801
   → 生成 challenge + 注册选项（写入 root-enroll-options.json）
   → challenge 存库时只存 SHA-256

3. 浏览器（必须在 http://localhost:7801 打开）
   → navigator.credentials.create(options)
   → 用户用 Passkey 确认

4. 服务端 completeRootEnrollment
   → 消费 challenge（一次性）
   → verifyRegistrationResponse（真实密码学校验）
   → 写凭据（只存公钥）
   → markRootEnrolled（一次性）
   → 永久关闭初始注册入口
```

**任何一步失败都不会创建 Root。**

---

## 3. Origin 与 RP ID 约束

| 项 | 值 |
|---|---|
| RP ID | `localhost` |
| 允许 Origin | `http://localhost:7801`（精确匹配） |
| Server 绑定 | `127.0.0.1` only |
| 传输 | 明文 HTTP（仅 loopback） |

**为什么 localhost 可以用 HTTP**：浏览器把 `localhost` 视为安全上下文例外，允许 WebAuthn。

**这不意味着允许外部访问**：Server 仍只绑定 loopback。若将来需要非本机访问，必须单独设计 HTTPS，**不得放宽当前限制**。

---

## 4. 会话

| 项 | 值 |
|---|---|
| Session ID | 32 字节 CSPRNG，base64url |
| 存储 | 只存 SHA-256 |
| 绝对 TTL | 8 小时 |
| 空闲 TTL | 30 分钟（每次校验滑动续期） |
| Cookie | `HttpOnly; SameSite=Strict; Path=/` |
| `Secure` | **未设置**（localhost HTTP 下设置会导致 Cookie 不被发送） |
| CSRF | 独立 token 校验（不复用 Cookie） |

**诚实的限制**：`Secure` 未启用。这是 localhost HTTP 的必然结果。一旦改用 HTTPS，必须同时启用 `Secure`。

---

## 5. 凭据备份与恢复

Passkey 的私钥在认证器里（Windows Hello / 硬件密钥 / 手机），**不在本系统**。

| 场景 | 结果 |
|---|---|
| 同一 Windows 用户、同一设备 | 正常登录 |
| 换 Windows 用户 | 凭据公钥还在 auth.db，但认证器私钥不可用 → **无法登录** |
| 换设备 | 取决于 Passkey 是否同步（iCloud/Google 会同步；硬件密钥不会） |
| auth.db 丢失 | 凭据记录丢失 → **无法登录**，必须重新 Enrollment（但入口已关闭） |

**恢复策略**：auth.db 已纳入统一备份。恢复 auth.db 即可恢复凭据记录——但仍需同一个 Passkey 私钥。

**当前没有「凭据丢失后的重置路径」**。这是有意的：能重置 Root 的机制本身就是攻击面。若需要，必须由你设计并批准（例如：物理恢复码、二次 Passkey）。

---

## 6. 未实现 / 未验证

| 项 | 状态 |
|---|---|
| 真实浏览器 UI 端到端 | **未验证**（无浏览器自动化环境） |
| 真实硬件认证器 | **未验证**（用软件认证器） |
| 多 Passkey 支持 | 数据结构支持，流程只注册一把 |
| 凭据丢失恢复 | **未实现**（需你设计） |
| 跨设备恢复 | **未实现** |
| TLS / Secure Cookie | **未实现** |
| 多用户 / 角色区分 | **未实现**（只有 Root 一个身份） |
