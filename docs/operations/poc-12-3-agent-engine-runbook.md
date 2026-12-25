# POC-12.3 Agent Engine 运行手册

## 1. 环境
- Windows 10 LTSC（19044），Node.js 26，MinGW GCC 15.2。
- 不使用 Docker/WSL；不访问旧中央目录或旧 Agent 目录。

## 2. 启动前
```bash
cd <repo>
npm ci
npm run sandbox:windows:test   # 12/12 PASS，生成 Sandbox Evidence
npm run test:non-docker
```

## 3. 状态
```bash
npm run runtime:status   # Runtime/Sandbox/Engine 分离状态
npm run engine:status    # Committee Native Agent Engine Bundle
npm run sandbox:windows:status
```

`runtime-integration.json` 的 `workerTokenVerified`/`jobMembershipVerified` 必须为 `true` 才算 Parent 独立验证通过；否则 Runtime Execution Readiness 保持锁定。

## 4. Demo
```bash
npm run poc12:3
```
Demo 使用 Process Sandbox（test_only，无 OS 隔离）和 Fake Provider；真实 AppContainer 验证用：
```bash
node --test tests/runtime/windows-appcontainer-integration.test.mjs
node --test tests/runtime/workpackage-agent-loop.test.mjs
```

## 5. 失败处置
- Worker 握手失败：检查 `stderrTail`（Adapter 错误已带出）。
- Sandbox Evidence stale：重新 `npm run sandbox:windows:test`。
- Run `outcome_unknown`：禁止重派发；先人工核实进程与副作用。
- Checkpoint `quarantine`：隔离该 Session/Run，不自动恢复。
- Review stale：重新评估 Criteria/Evidence 后重新提交独立 Review。

## 6. CI
Windows/Linux 非 Docker workflow：`.github/workflows/poc11-non-docker.yml`。
Docker 历史失败保留，不作为本阶段通过条件。
