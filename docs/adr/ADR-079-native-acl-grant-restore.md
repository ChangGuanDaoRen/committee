# ADR-079：工作区授权使用原生 ACL API 并保证恢复

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

- 移除 `_wsystem` + `icacls`。
- `GetNamedSecurityInfoW` 取原 DACL，`SetEntriesInAclW` 添加 AppContainer SID 的
  读/写/执行 ACE，`SetNamedSecurityInfoW` 应用。
- 原始安全描述符转 SDDL 保存；退出（正常/失败/Ctrl+C）时用
  `SetFileSecurityW` 恢复。
- `--grant-workspace` 必须配合 `--allow-root`；拒绝 UNC、符号链接、junction、
  不存在目录、最终路径与请求路径不一致的目录。

## 理由

`icacls` 通过 Shell 拼接路径，路径里的特殊字符可以注入命令；
而且 POC-11 没有保存/恢复原 DACL，失败时可能留下永久授权。

## 未解决

- Windows 可能规范化 SDDL 控制标志（如 AI）；测试比较的是 ACE 列表。
- 目录替换竞争窗口已通过句柄最终路径校验缩小，但未做持续监视。
