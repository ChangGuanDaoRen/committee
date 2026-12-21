# ADR-004：Runtime Adapter 是唯一执行引擎接入边界

- 状态：已实施（POC-04）
- 日期：2026-12-21
- 范围：技术决策

## 背景

Committee 需要执行真实工作，但执行引擎会更换（my-agent、其他 Agent Runtime、未来的自研引擎）。如果让组织内核直接依赖某个引擎的 API，换引擎就要改组织代码。

## 决策

**所有执行引擎通过统一的 `RuntimeAdapter` 合同接入，组织内核不 import 任何具体引擎。**

合同包含 11 个必需方法 + `resumeRun` 可选方法，以及 `CapabilityManifest`。

## 理由

1. 组织权威与执行实现解耦：换引擎不影响组织事实。
2. 能力必须显式声明：`unknown` 不等于 `true`，无法确认的能力不能当可用。
3. 身份必须可核验：`attestIdentity` 让 Registry 能拒绝不可信引擎。
4. 参数边界可控：Adapter 拿不到 Org Store、数据库句柄或凭据。

## 代价

- 每个新引擎都要写一层 Adapter 与合同测试。
- 引擎的独有能力（如 my-agent 的 ChildRun）不能直接暴露，必须经 Committee 判断是否允许。

## 替代方案

| 方案 | 否决理由 |
|---|---|
| 组织内核直接调用引擎 API | 换引擎要改组织代码 |
| 用通用 HTTP 接口代替合同 | 无法表达能力声明与身份核验 |
| 让引擎自己注册 Adapter | Runtime 不应拥有系统配置权 |
