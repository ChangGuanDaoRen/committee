# ADR-060：Windows 原生隔离选 AppContainer

- 状态：已实施（POC-11 预研）
- 日期：2026-12-23

## 决策

路线 = AppContainer（核心边界）+ 最小文件授权 + 默认无网络 capability + Job Object 资源限制。
Restricted Token 作为额外限制。不使用 Docker。

## 依据

Microsoft 官方 AppContainer Isolation / Restricted Tokens 文档；
本机实测（MinGW gcc，无需管理员）：
读敏感文件 DENIED(err=5)、未授权写 DENIED、授权工作区 ALLOWED、网络 DENIED(10013)。
