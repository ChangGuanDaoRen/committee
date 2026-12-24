# POC-11.1 安全复审摘要

> 最后核实：2026-12-23

## 发现并修复的真实问题

1. **知识来源授权继承漏洞**：空 `sourceIds` 曾被当作「不限」，
   历史 Mandate（带知识 action 但无 sourceIds）会意外获得全部 Vault 访问。
   已改为显式 sourceIds 强制（ADR-067），并有 MP16–MP19 测试。
2. **CI 缺 `npm ci`**：非 Docker CI 两个 Job 直接跑测试，
   依赖未安装导致大量测试文件加载失败（不是业务缺陷，但让 CI 信号失真）。
3. **图谱截断无提示**：超过 200 节点时静默返回完整图谱外观 → 现标记 partial。
4. **Profile 恶意输入**：之前只做字段白名单与 hash，缺大小/深度/重复 id/原型污染/路径穿越防护。
5. **跨 Store 不一致无对账**：工单与 Run/Artifact/Proposal 可能失配而无检测手段。

## 未发现越权路径的项

- 缓存：门禁在进服务前执行；缓存键不含主体但调用方已被授权。
- 委派：子集校验含 sourceIds/projectIds。
- 角色 / 项目归属：不产生权限。
- 图谱统计：基于可见来源构建。

---

## POC-11.2 复核补充（2026-12-24）

POC-11.2 独立复审了本报告的结论，并额外发现/修复：

1. **多 Mandate 不合并**：评估器只返回第一条命中 Mandate，导致多来源授权失效；
   已改为收集全部命中（ADR-082）。
2. **Vault/项目元数据泄漏**：`listVaults` 返回 CLI 全部 Vault；`listProjects` /
   `searchProjectDocuments` 未按来源过滤。已按显式 `sourceIds` 过滤（ADR-083）。
3. **对账静默跳过**：缺依赖时 `ok` 仍可能为 true；已改为 coverage fail-closed（ADR-081）。
4. **沙箱状态硬编码 PASS**：已改为证据链校验（ADR-080）。

本报告原有结论（显式 sourceIds、无历史继承、项目不替代来源）仍然成立。
详细安全审计见 `docs/security/poc-11-2-security-audit.md`。
