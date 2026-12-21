# ADR-005：Organization / Tool Journal / Run Store 三域分离

- 状态：已实施（POC-04）
- 日期：2026-12-21
- 范围：技术决策

## 背景

POC-03 已有 Org Store 与 Tool Execution Journal 两个事实域。POC-04 引入 Run 生命周期，直觉上可以并入其中任何一个。

## 决策

**Run 事实使用独立数据库 `runtime.db`，与 `org.db`、`tool-journal.db` 完全分离。**

| 事实域 | 权威内容 | 写入频率 | 重建成本 |
|---|---|---|---|
| Organization | 组织事实（Principal/Committee/Mandate） | 低 | 高 |
| Tool Execution | 工具副作用审计 | 中 | 中 |
| Runtime Run | 执行生命周期 | 高 | 低 |

## 理由

1. 语义不同：组织事实需要长期权威与参与不变量；Run 是一次性执行记录。
2. 频率不同：混在一起会让组织事件表的可读性与重建成本急剧上升。
3. 损坏隔离：Run Store 损坏不应影响组织事实与工具审计。
4. 保留策略不同：组织事件不可删；Run 事件未来可按策略归档。

## 代价

- 三套 schema、三套迁移、三套备份。
- 跨域查询需要显式 join（如 Run → Tool Journal 通过 invocationId）。

## 验证

- `RT6`：Run 事件不写入 Org 事件流。
- `RT7`：Run 事件不写入 Tool Journal。
- `RT8`：三个文件互不相同。
- `poc04` 演示第 17 步输出「三库是不同文件 = true」。
