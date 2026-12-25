# POC-12.4 Agent Truth and Recovery 运行手册

## 1. 安装/测试
```bash
npm ci
npm run audit:legacy
npm run test:non-docker
npm run sandbox:windows:test
node --test tests/runtime/windows-appcontainer-integration.test.mjs
node --test tests/runtime/workpackage-agent-loop.test.mjs
npm run poc12:4
```

## 2. 状态
```bash
npm run runtime:status
npm run engine:status
npm run sandbox:windows:status
```

## 3. 失败处置
- `RUNTIME_CONTEXT_SOURCE_CHANGED`：重新生成 WorkPackage Context Manifest，禁止使用旧 Manifest。
- `RUNTIME_CONTEXT_SOURCE_DENIED`：检查 Knowledge Policy Gate / Mandate Source Scope。
- `RUNTIME_CONTEXT_INVALID`：检查 WorkPackage/Committee/Membership。
- `RUNTIME_WAIT_TIMEOUT`：Run 可能仍在执行；先 `inspectRun`，不得当作完成。
- `outcome_unknown`：禁止自动重派发；检查进程、Sandbox 所有权和 Tool Journal。
- Checkpoint `quarantine`：保留现场，人工核对后再决定；不自动恢复。
- Review stale：重新验证 Artifact/Source/Tool/Run Evidence 后重新提交独立 Review。

## 4. 诊断输出
只显示 Run/Session/Checkpoint 状态、Hash、Invocation ID、Budget/Deadline；不输出 API Key、Cookie、完整 Prompt、Vault 正文或凭据。
