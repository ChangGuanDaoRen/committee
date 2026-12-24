# ADR-077：沙箱子进程使用显式环境变量白名单

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

不再把 `lpEnvironment` 设为 `NULL`。启动器自建 Unicode 环境块：

- 固定允许系统变量（SystemRoot / SystemDrive / windir / NUMBER_OF_PROCESSORS /
  PROCESSOR_ARCHITECTURE / OS / PATHEXT）
- TEMP / TMP / LOCALAPPDATA / APPDATA 重定向到工作区子目录
- PATH 只含 system32 与 Windows 根
- `--env-allow` 额外变量必须显式声明，且变量名不得匹配敏感模式

## 理由

`NULL` 等于继承父进程全部环境变量：API Key、Token、Cookie、代理凭据都会进入子进程。
AppContainer 只隔离文件/网络，不隔离环境变量。

## 注意

`LOCALAPPDATA` 是 AppContainer 创建进程的硬性必需项（缺失会返回
`ERROR_ENVVAR_NOT_FOUND`）；把它指向工作区而不是真实用户目录，避免暴露真实配置路径。
