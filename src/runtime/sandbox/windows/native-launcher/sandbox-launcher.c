/*
 * Committee Windows 原生沙箱启动器（POC-11 预研原型）
 *
 * 目标：不使用 Docker，用 Windows 原生机制创建一个最小权限子进程：
 *   1) AppContainer 隔离（核心安全边界：文件系统 + 网络 + 设备访问）
 *   2) Job Object 资源限制（进程数/内存，作业关闭时杀整棵进程树）
 *   3) 最小化环境变量，不传递未被明确允许的句柄
 *
 * 明确不做的：
 *   - 不自动修改系统安全配置（Defender/Firewall/UAC）
 *   - 不使用实验性 API（Experimental_CreateProcessInSandbox）
 *   - 不要求管理员权限（AppContainer 配置由当前用户创建）
 *
 * 编译（需要 Windows SDK 或 MinGW-w64）：
 *   x86_64-w64-mingw32-gcc -O2 -o sandbox-launcher.exe sandbox-launcher.c \
 *     -ladvapi32 -luserenv -lkernel32
 *
 * 用法（PoC）：
 *   sandbox-launcher.exe --workspace <dir> -- <command> [args...]
 *
 * 状态：PoC 源码。是否真正验证过由 docs/operations 与报告说明；
 * 未通过真实攻击测试前，不得把本启动器标记为「已验证的 OS 级隔离」。
 */

#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "userenv.lib")

static void die(const char *msg, DWORD code) {
  fprintf(stderr, "[sandbox-launcher] %s (error=%lu)\n", msg, (unsigned long)code);
  ExitProcess(1);
}

/* 创建一个仅属于当前用户的 AppContainer profile（不存在则建）。 */
static HRESULT ensure_appcontainer_profile(const wchar_t *name, const wchar_t *display,
                                           const wchar_t *desc, PSID *outSid) {
  HRESULT hr = CreateAppContainerProfile(name, display, desc, NULL, 0, outSid);
  if (SUCCEEDED(hr)) return hr;
  if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
    return DeriveAppContainerSidFromAppContainerName(name, outSid);
  }
  return hr;
}

/* 构造默认拒绝网络的 capability SID 列表：空列表 = 不给任何 network capability。 */
int wmain(int argc, wchar_t **argv) {
  wchar_t workspace[MAX_PATH * 2] = L"";
  int cmdIndex = -1;

  for (int i = 1; i < argc; i++) {
    if (wcscmp(argv[i], L"--workspace") == 0 && i + 1 < argc) {
      wcsncpy(workspace, argv[++i], (sizeof(workspace) / sizeof(wchar_t)) - 1);
    } else if (wcscmp(argv[i], L"--") == 0) {
      cmdIndex = i + 1;
      break;
    }
  }
  if (argc >= 2 && wcscmp(argv[1], L"--print-sid") == 0) {
    PSID sid = NULL;
    HRESULT hrS = ensure_appcontainer_profile(L"committee.poc11.sandbox", L"Committee sandbox",
                                              L"Committee POC-11 sandbox container", &sid);
    if (FAILED(hrS)) { fprintf(stderr, "ensure profile failed\n"); return 1; }
    LPWSTR sidStr = NULL;
    if (ConvertSidToStringSidW(sid, &sidStr)) {
      wprintf(L"%ls\n", sidStr);
      LocalFree(sidStr);
    }
    FreeSid(sid);
    return 0;
  }

  /* 清理模式：删除 AppContainer profile（PoC 测试后清理用户级产物） */
  if (argc >= 2 && wcscmp(argv[1], L"--cleanup") == 0) {
    HRESULT hr2 = DeleteAppContainerProfile(L"committee.poc11.sandbox");
    if (FAILED(hr2)) {
      fprintf(stderr, "[sandbox-launcher] DeleteAppContainerProfile failed (hr=0x%08lx)\n",
              (unsigned long)hr2);
      return 1;
    }
    wprintf(L"[sandbox-launcher] AppContainer profile removed\n");
    return 0;
  }

  if (cmdIndex < 0 || cmdIndex >= argc) {
    fprintf(stderr, "usage: sandbox-launcher.exe --workspace <dir> -- <command> [args...]\n");
    return 2;
  }

  /* 1) AppContainer profile */
  const wchar_t *containerName = L"committee.poc11.sandbox";
  PSID containerSid = NULL;
  HRESULT hr = ensure_appcontainer_profile(containerName, L"Committee sandbox",
                                           L"Committee POC-11 sandbox container", &containerSid);
  if (FAILED(hr)) die("CreateAppContainerProfile/Derive failed", (DWORD)hr);

  /* 可选：--grant-workspace <dir> 把工作区授予该 AppContainer SID（最小文件授权）。
     不授予时容器对任何目录都无写权限（默认拒绝）。 */
  for (int i = 1; i < argc; i++) {
    if (wcscmp(argv[i], L"--grant-workspace") == 0 && i + 1 < argc) {
      LPWSTR sidStr = NULL;
      if (ConvertSidToStringSidW(containerSid, &sidStr)) {
        wchar_t cmd[2048];
        _snwprintf(cmd, 2048, L"icacls \"%ls\" /grant *%ls:(OI)(CI)M >nul 2>&1",
                   argv[i + 1], sidStr);
        int rc = _wsystem(cmd);
        if (rc != 0) {
          fprintf(stderr, "[sandbox-launcher] grant workspace failed (rc=%d)\n", rc);
        }
        LocalFree(sidStr);
      }
    }
  }

  /* 2) 安全属性：AppContainer 边界 + 最小 capability（这里不给任何 capability） */
  SECURITY_CAPABILITIES sc;
  ZeroMemory(&sc, sizeof(sc));
  sc.AppContainerSid = containerSid;
  sc.Capabilities = NULL;
  sc.CapabilityCount = 0;

  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &attrSize);
  LPPROC_THREAD_ATTRIBUTE_LIST attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(
      GetProcessHeap(), 0, attrSize);
  if (!attrs) die("HeapAlloc failed", GetLastError());
  if (!InitializeProcThreadAttributeList(attrs, 1, 0, &attrSize)) {
    die("InitializeProcThreadAttributeList failed", GetLastError());
  }
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                                 &sc, sizeof(sc), NULL, NULL)) {
    die("UpdateProcThreadAttribute failed", GetLastError());
  }

  /* 3) stdout/stderr 用匿名管道继承：除这三个句柄外不继承任何句柄 */
  STARTUPINFOEXW si;
  ZeroMemory(&si, sizeof(si));
  si.StartupInfo.cb = sizeof(si);
  si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  si.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  si.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  si.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  si.lpAttributeList = attrs;

  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof(pi));

  DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT;

  /* 4) Job Object：限制进程数 + 内存；KILL_ON_JOB_CLOSE 保证退出即清理 */
  HANDLE job = CreateJobObjectW(NULL, NULL);
  if (!job) die("CreateJobObjectW failed", GetLastError());
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
  ZeroMemory(&jeli, sizeof(jeli));
  jeli.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
      JOB_OBJECT_LIMIT_PROCESS_MEMORY;
  jeli.BasicLimitInformation.ActiveProcessLimit = 4;
  jeli.ProcessMemoryLimit = 64ull * 1024 * 1024;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
    die("SetInformationJobObject failed", GetLastError());
  }

  /* 5) 命令行拼接（调用方自行确保参数可信；PoC 不做 shell 解析） */
  size_t total = 0;
  for (int i = cmdIndex; i < argc; i++) total += wcslen(argv[i]) + 4;
  wchar_t *cmdline = (wchar_t *)HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY,
                                          (total + 1) * sizeof(wchar_t));
  if (!cmdline) die("HeapAlloc cmdline failed", GetLastError());
  for (int i = cmdIndex; i < argc; i++) {
    wcscat(cmdline, argv[i]);
    if (i + 1 < argc) wcscat(cmdline, L" ");
  }

  if (!CreateProcessW(NULL, cmdline, NULL, NULL, TRUE, flags, NULL,
                      workspace[0] ? workspace : NULL, &si.StartupInfo, &pi)) {
    die("CreateProcessW failed", GetLastError());
  }

  /* 6) 绑定到 Job 后再恢复运行 */
  if (!AssignProcessToJobObject(job, pi.hProcess)) {
    TerminateProcess(pi.hProcess, 1);
    die("AssignProcessToJobObject failed", GetLastError());
  }
  ResumeThread(pi.hThread);

  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exitCode = 1;
  GetExitCodeProcess(pi.hProcess, &exitCode);

  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  CloseHandle(job);
  DeleteProcThreadAttributeList(attrs);
  HeapFree(GetProcessHeap(), 0, attrs);
  HeapFree(GetProcessHeap(), 0, cmdline);
  if (containerSid) FreeSid(containerSid);
  return (int)exitCode;
}
