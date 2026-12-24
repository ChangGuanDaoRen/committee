# ADR-085：Windows CI 真实编译并运行沙箱测试，Docker Job 只是范围声明

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

- `poc11-non-docker.yml` 的 Windows Job 安装 MinGW，执行 `sandbox:windows:test` 生成证据，
  再执行 `sandbox:windows:status`。
- Linux Job 执行 `sandbox:windows:status`，必须显示 `not_applicable`。
- `docker-scope-notice` Job 只输出范围声明，名字明确写「not a Docker verification」。
- 不修改 `poc09-ci.yml` 与任何 Docker 测试/Docker 源码来制造绿色。

## 理由

用 Linux 结果代替 Windows 隔离测试是不合格的；Docker 状态说明也不能冒充 Docker 安全验证。
