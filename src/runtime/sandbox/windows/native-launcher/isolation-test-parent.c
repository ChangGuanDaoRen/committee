/*
 * Committee Windows 沙箱句柄/环境测试父进程（POC-11.2）
 *
 * 作用：
 *   1) 创建两个可继承的合成句柄：
 *        - allowed  ：显式通过 --test-handle 传给子进程（应在子进程中可用）
 *        - sentinel ：不传给子进程（不应在子进程中可见）
 *   2) 设置合成敏感环境变量（COMMITTEE_FAKE_SECRET / OPENAI_API_KEY /
 *      AWS_SECRET_ACCESS_KEY）与一个允许传递的变量（COMMITTEE_ALLOWED_VAR）
 *   3) 启动 sandbox-launcher.exe，让它再启动 isolation-probe.exe --handle
 *   4) 打印子进程输出
 *
 * 编译：gcc -O2 -municode -o isolation-test-parent.exe isolation-test-parent.c
 * 用法：isolation-test-parent.exe <launcher.exe> <probe.exe> <workspace> <allowRoot> <sensitiveDir>
 */
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

static void set_env(const wchar_t *name, const wchar_t *value) {
  SetEnvironmentVariableW(name, value);
}

int wmain(int argc, wchar_t **argv) {
  if (argc < 6) {
    fwprintf(stderr, L"usage: isolation-test-parent.exe <launcher> <probe> <workspace> <allowRoot> <sensitiveDir>\n");
    return 2;
  }
  const wchar_t *launcher = argv[1];
  const wchar_t *probe = argv[2];
  const wchar_t *workspace = argv[3];
  const wchar_t *allowRoot = argv[4];
  (void)argv[5];

  SECURITY_ATTRIBUTES sa;
  ZeroMemory(&sa, sizeof(sa));
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = TRUE;

  /* 两个事件都置为已信号：子进程只有在真正继承了该句柄时才会看到 WAIT_OBJECT_0。
     若未继承、句柄数值恰好与子进程其他句柄重复，也不会误判为继承。 */
  HANDLE allowed = CreateEventW(&sa, TRUE, TRUE, NULL);
  HANDLE sentinel = CreateEventW(&sa, TRUE, TRUE, NULL);
  if (!allowed || !sentinel) {
    fwprintf(stderr, L"CreateEventW failed (err=%lu)\n", GetLastError());
    return 1;
  }

  set_env(L"COMMITTEE_FAKE_SECRET", L"synthetic-secret-value");
  set_env(L"OPENAI_API_KEY", L"sk-synthetic-not-real");
  set_env(L"AWS_SECRET_ACCESS_KEY", L"synthetic-aws-not-real");
  set_env(L"COMMITTEE_ALLOWED_VAR", L"allowed-value");

  wchar_t cmd[8192];
  _snwprintf(cmd, 8192,
             L"\"%ls\" --workspace \"%ls\" --allow-root \"%ls\" --grant-workspace \"%ls\" "
             L"--env-allow COMMITTEE_ALLOWED_VAR --test-handle %llu "
             L"-- \"%ls\" --handle %llu %llu",
             launcher, workspace, allowRoot, workspace,
             (unsigned long long)(ULONG_PTR)allowed,
             probe,
             (unsigned long long)(ULONG_PTR)allowed,
             (unsigned long long)(ULONG_PTR)sentinel);

  STARTUPINFOW si;
  ZeroMemory(&si, sizeof(si));
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof(pi));

  if (!CreateProcessW(NULL, cmd, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
    fwprintf(stderr, L"CreateProcessW(launcher) failed (err=%lu)\n", GetLastError());
    CloseHandle(allowed);
    CloseHandle(sentinel);
    return 1;
  }
  WaitForSingleObject(pi.hProcess, 60000);
  DWORD exitCode = 1;
  GetExitCodeProcess(pi.hProcess, &exitCode);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  CloseHandle(allowed);
  CloseHandle(sentinel);

  /* 恢复环境，避免影响后续测试 */
  set_env(L"COMMITTEE_FAKE_SECRET", NULL);
  set_env(L"OPENAI_API_KEY", NULL);
  set_env(L"AWS_SECRET_ACCESS_KEY", NULL);
  set_env(L"COMMITTEE_ALLOWED_VAR", NULL);

  wprintf(L"TEST_PARENT_EXIT: %lu\n", (unsigned long)exitCode);
  return (int)exitCode;
}
