# ADR-019：Server 只通过 Query Facade 读取，Membership 不等于读取授权

- 状态：已实施（POC-07）
- 日期：2026-12-21

## 背景

POC-06 的 `src/server/api/index-api.mjs` 直接访问 `committee.__internal.store` /
`runStore` / `journal`（12 处），并用「是否该委员会有效成员」判断可见性。

## 决策

1. Server 只调 `committee.queries`（受控 Query Facade），零 `__internal`。
2. 读取需要**显式 read action Mandate**；Membership 只是附加条件，不是替代。
3. 列表端点必须显式带 `committeeId`。
4. Runtime / Execution 各自独立门禁（Run 与 Artifact 分开、Invocation 只看自己的）。
5. 查询结果逐项字段裁剪，不返回底层对象、不返回原始参数与结果。

## 理由

1. `resourceIds: []` 的 Mandate 是「不限资源」——配合 Membership 判断会变成跨委员会万能钥匙。
2. Membership 是成员资格，不是读取授权。组织里可以有「成员但不能看全部内容」。
3. 读取与写入一样需要可授权对象，所以 Action Catalog 必须登记 `*.read`。

## 代价

- 需要 7 个新 read action，每个参与者都要额外签 Mandate。
- 列表端点必须带 committeeId，前端要改。

## 验证

- `AB1`：源码级无 `__internal`
- `AB6`：有 Membership、无 read Mandate → 拒绝
- `AB17`：Dashboard 不统计无权委员会
