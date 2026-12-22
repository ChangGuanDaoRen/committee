# POC-09：Passkey 冗余与账户安全

> 状态：**多凭据管理已实现并通过真实 WebAuthn 测试；Root 未注册**
> 最后核实：2026-12-22

---

## 1. 为什么用多 Passkey 而不是「万能重置」

「万能重置入口」本身就是最大的攻击面：

- 重置码泄漏 → 攻击者获得 Root
- 重置 API 被绕过 → 同上
- CLI 无条件重建 Root → 同上

因此本阶段的设计选择是：**用冗余凭据做恢复，不提供任何绕过 Passkey 的路径。**

---

## 2. 多凭据

| 能力 | 实现 |
|---|---|
| 注册第 2/3 把 | `beginAdditionalCredential` / `completeAdditionalCredential` |
| 防止重复注册同一认证器 | `excludeCredentials` 列出已有凭据 |
| 不改动 Root 状态 | `enrolledAt` / `enrollmentClosed` 保持不变 |
| 每把独立登录 | 各自持有 ES256 密钥对，独立验签 |

证据：MP1–MP7。

---

## 3. 凭据管理

| 操作 | 语义 | 保护 |
|---|---|---|
| `renameCredential` | 改设备标签 | 只改 label，不动公钥/计数器 |
| `revokeCredential` | 撤销单把 | 连带撤销其会话 |
| 撤销最后一个 | **默认拒绝** | 会失去登录能力 |
| `force: true` | 明确知情下撤销最后一个 | 调用方必须显式传 |

证据：MP8–MP13。

---

## 4. 冗余健康度

`getRootStatus()` 返回：

```js
{
  credentialCount: 2,
  hasRedundancy: true,
  redundancyWarning: null,   // 或 "只有一把 Passkey：..."
  credentials: [
    { credentialIdPrefix: 'abc123def456', label: '笔记本', lastUsedAt: '...', status: 'active' }
  ]
}
```

**不返回**：完整 credentialId、publicKey、私钥（私钥从不离开认证器）。

证据：MP15。

---

## 5. 无万能重置入口（断言）

测试 MP20 检查 `webauthn-service` 的方法列表，断言不存在：

- `resetRoot`
- `forceReset`
- `recreateRoot`
- `clearCredentials`
- `deleteAllCredentials`
- `bypassEnrollment`

---

## 6. 恢复策略

| 场景 | 结果 |
|---|---|
| 一把 Passkey 丢失，还有另一把 | 用剩下的那把登录，撤销丢失的，注册新的 |
| 所有 Passkey 都丢失 | **无法登录**。这是设计选择 |
| 硬件密钥损坏 | 同上（若有第二把则不受影响） |
| 换 Windows 用户 | 凭据公钥还在 auth.db，但认证器私钥不可用 → 无法登录 |
| auth.db 丢失 | 凭据记录丢失 → 无法登录（但可从备份恢复记录，仍需私钥） |

**当前没有「全部丢失后的恢复路径」。** 这是有意的：任何能重置 Root 的机制
都是攻击面。若需要，必须由用户设计并批准（例如：物理恢复码、企业密钥托管）。

---

## 7. 未实现

| 项 | 状态 |
|---|---|
| 跨设备密钥导出 | **未实现**（需用户批准） |
| 恢复码 | **未实现**（有意不提供） |
| 多用户 / 角色区分 | **未实现**（只有 Root） |
| 凭据使用的地理位置审计 | **未实现** |
| 异常登录自动告警 | **未实现**（只有审计记录） |

---

## 8. 剩余风险

| 风险 | 级别 | 说明 |
|---|---|---|
| 所有 Passkey 丢失 → 永久失去 Root | **High** | 设计选择，需用户理解 |
| 无跨设备恢复 | **High** | 换设备需重新 Enrollment（但入口已关闭） |
| 无异常登录告警 | **Medium** | 只有事后审计 |
| 凭据管理需已认证会话 | 已实现 | 但 UI 端未做二次 Passkey 验证 |
