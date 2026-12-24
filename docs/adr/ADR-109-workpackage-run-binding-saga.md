# ADR-109：WorkPackage–Run 预绑定 Saga

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

Run 创建成功后、真实派发前，先调用 WorkPackage `linkRun`。失败则 Outbox
blocked、RunFailed，不启动 Worker。跨 Store 不做分布式事务；通过 Outbox +
对账识别待修复状态，修复只允许幂等继续。
