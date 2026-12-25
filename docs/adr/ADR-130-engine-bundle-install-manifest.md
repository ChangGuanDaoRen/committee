# ADR-130：Engine Bundle Installation Must Match Manifest

## 状态
Accepted（POC-12.4）

## 决策
- `ENGINE_FILES` 是唯一可信 Engine Bundle 清单。
- `installAgentEngine` 只复制清单中的 `src/agent-engine/` 文件；逐文件校验源/目标 Hash。
- 安装目录出现清单外文件即拒绝。
- Worker 使用 `vm.SourceTextModule` 仅作为隔离环境内的源码加载机制；OS 安全边界仍由 Sandbox Provider 提供。
- Checkpoint/Context 绑定 Parent 计算的 Engine Build Hash。
