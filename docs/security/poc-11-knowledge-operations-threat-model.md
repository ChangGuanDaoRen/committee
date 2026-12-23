# POC-11 威胁模型：知识运营与工作包

> 最后核实：2026-12-23

| 威胁 | 防护 | 验证 |
|---|---|---|
| 缓存串主体 | 缓存键不含主体；门禁在进服务前执行 | MP1–MP2, MP7 |
| 写入后读到旧缓存 | 写入后立即失效该 Vault 缓存 | SC11–SC13, SC20 |
| 批量查询越权 | 每条命令单独校验；projectContext 先过滤来源再查 | BT7, MP1 |
| 图谱泄漏无权数量 | 只从可见来源建图再统计 | GP13–GP14, MP10 |
| 项目归属当授权 | 门禁只看 Mandate + sourceIds | MP4, MP12 |
| 委派扩权 | sourceIds/projectIds 纳入子集校验 | MP14–MP15 |
| 角色名赋权 | 职务不产生权限 | MP13 |
| 上下文清单混入无权来源 | allowedSourceIds 校验 | WP4, MP11, WP14 |
| 用 outcome_unknown 冒充完成 | submitForReview 拒绝 | WP6 |
| Profile 泄漏路径/凭据 | 白名单导出 + 禁用键递归拒绝 | PF2–PF3, PF7 |
| Profile 静默改写配置 | 默认 dry-run；需 --confirm-source | PF8, PF12, PF15 |
| 工作包正文入库 | 只存引用 + Hash | WP3, WP4 |
| CLI 进程风暴 | 调度器并发上限 + 缓存 + 合并 | SC1–SC4 |
| 真实 Vault 被自动写 | live-smoke 需双确认；默认不运行 | LS1–LS2 |

## 剩余风险

- 真实 Vault 写入未验证（`live_write_not_verified`）。
- SQLite 全库未加密：知识引用/标题等元数据仍是明文（如实记录）。
- `partially_verified` 的 Windows 隔离不足以支撑真实执行开放。
