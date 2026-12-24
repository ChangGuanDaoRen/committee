# ADR-111：Artifact 在进程退出后由 Parent 收集

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

先停止 Bridge/Worker，再读取 Workspace outputs/；只收普通文件，拒绝链接/目录/
穿越；Parent 重算 SHA-256/大小/MIME；超过 maxArtifactBytes/maxOutputBytes 拒绝。
Worker 声明的 Hash 不是权威。
