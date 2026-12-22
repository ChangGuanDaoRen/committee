# 架构：认证与会话（POC-08）

## 1. 分层

```
浏览器 (WebAuthn API)
   ↓ navigator.credentials
HTTP Server (loopback only)
   ↓ Origin / RP ID / CSRF 校验
API (index-api.mjs)
   ↓ Session Cookie → ActorContext
WebAuthn Service (webauthn-service.mjs)
   ↓ @simplewebauthn/server 真实验签
Auth Store (auth.db)
```

## 2. 数据模型

```
auth_credential    凭据（只存公钥）
  credential_id PK
  principal_id
  public_key BLOB
  counter           签名计数器
  status            active / revoked / suspended

auth_challenge     一次性 challenge（只存 SHA-256）
  challenge_hash PK
  purpose           registration / authentication / root_enrollment
  expires_at_ms
  consumed_at       非 NULL 即已用

auth_session       会话（只存 sessionId 的 SHA-256）
  session_hash PK
  principal_id
  absolute_expires_ms
  idle_expires_ms
  status

auth_audit         审计（数据库触发器保证只追加）
auth_state         Root Enrollment 状态、策略版本
auth_rate_limit    失败计数与锁定
```

## 3. 为什么只存 hash

- **Challenge**：即使 auth.db 泄漏，也无法重放（原始 challenge 只在内存/浏览器里）
- **Session ID**：即使 auth.db 泄漏，也无法冒用会话

代价：无法从库里反查原始值。诊断时只能看到 hash 前缀。

## 4. 会话生命周期

```
beginAuthentication   → 创建 challenge
completeAuthentication → 消费 challenge → 验证签名 → 更新计数器
                       → 生成新 sessionId（32 字节随机）
                       → 存 hash → 返回原始 ID 给浏览器（Cookie）
validateSession       → 查 hash → 检查绝对/空闲过期 → 滑动续期
logout                → status = revoked
```

## 5. 与 ActorContext 的关系

Session 不直接等于身份。流程是：

```
Cookie(sessionId)
  → Auth Store 校验 sessionHash 与过期
  → 取 principalId
  → 用该 principalId 向认证器换取 ActorContext
  → ActorContext 进入 Policy Gate
```

**关键**：`ActorContext` 仍由 `Authenticator` 签发（模块私有 WeakSet），Session 只是「证明你是谁」的载体，不绕过 `ActorContext` 机制。

## 6. 已知缺口

| 缺口 | 说明 |
|---|---|
| 单用户 | 只有 Root 一个身份，无多用户/角色区分 |
| 无凭据恢复 | 凭据丢失后无法重置 |
| 无 TLS | localhost HTTP，Cookie 无 `Secure` |
| 无 Session 列表 UI 的实时刷新 | 需手动刷新 |
