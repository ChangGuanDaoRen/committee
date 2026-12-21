# ADR-009：production_locked 的 Authenticator 实例绑定与公开 API 收敛

- 状态：已实施（POC-04）
- 日期：2026-12-21
- 范围：技术决策

## 背景

POC-03 的 `assertTrustedActorContext` 是全局函数，只证明「某个 Authenticator 签发过」，不能证明是**当前实例**签发的。同时公开 API 暴露了能自签身份与绕过门禁的能力。

## 决策

1. **实例绑定**：`actor-context` 用模块私有 WeakMap 记录 context → issuerBrand；`TestAuthenticator.assertContext` 额外要求 `isContextIssuedBy(context, brand)` 且 session 在本实例会话表内。
2. **同步校验**：`assertContext` 是同步方法，避免「Promise 忘了 await」的漏洞。
3. **系统品牌**：`isSystemAuthenticator` 用 WeakSet 判断认证器是否由系统工厂创建，外部伪造 `{testOnly:true}` 无效。
4. **公开 API 收敛**：只导出 `openCommittee`、`MODES`、错误类型与只读常量。
5. **`__internal` 仅 test_only**：生产模式该属性不存在（不是 undefined 的可用对象）。
6. **exports 收敛**：`{".": "./src/index.mjs"}`，无通配子路径。

## 理由

1. 不绑定实例，A 实例的测试身份能操作 B 实例，实例隔离形同虚设。
2. 生产模式必须 fail-closed：没有真实认证器时不允许任何写操作。
3. 公开 API 不应直接暴露底层写权限，否则消费者很容易误用。

## 代价

- 每个测试都要显式传 `mode: TEST_ONLY`。
- 内部符号要改从具体模块导入（仓库内部允许）。

## 验证

`tests/authorization/public-api-boundary.test.mjs`（16 项），包括 AB1（A 实例身份不能操作 B 实例）、PA4/PA5（生产模式无 `__internal`）、PA1（不导出 `issueActorContext`）。
