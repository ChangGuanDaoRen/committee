/*
 * Committee Windows 原生沙箱隔离探针（POC-11.2 加固版）
 *
 * 用途：在 AppContainer 内运行，逐项探测隔离判据，输出 PASS/DENY 标记。
 * 只读合成目录与合成内容；不读取真实用户凭据。
 *
 * 编译：gcc -O2 -municode -o isolation-probe.exe isolation-probe.c -lws2_32 -ladvapi32
 *
 * 模式：
 *   isolation-probe.exe <workspace> <fakeSensitiveDir>     默认隔离检查
 *   isolation-probe.exe --argv <arg>...                    原样回显参数（hex）
 *   isolation-probe.exe --env <workspace>                  环境变量检查
 *   isolation-probe.exe --handle <allowed> <sentinel>      句柄白名单检查
 *   isolation-probe.exe --job                              进程数 + 内存限制检查
 *   isolation-probe.exe --spawn-tree                       残留进程检查
 */
#define _WIN32_WINNT 0x0A00
#include <winsock2.h>
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

static BOOL tryReadFile(const wchar_t *path) {
  HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return FALSE;
  CloseHandle(h);
  return TRUE;
}

static void connect_probe(const char *label, const char *ip, int port, int timeoutSec) {
  SOCKET sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (sock == INVALID_SOCKET) {
    wprintf(L"%hs: ERROR (socket=%d)\n", label, WSAGetLastError());
    return;
  }
  u_long nonblocking = 1;
  ioctlsocket(sock, FIONBIO, &nonblocking);
  struct sockaddr_in addr;
  ZeroMemory(&addr, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((u_short)port);
  addr.sin_addr.s_addr = inet_addr(ip);
  int rc = connect(sock, (struct sockaddr *)&addr, sizeof(addr));
  if (rc == 0) {
    wprintf(L"%hs: ALLOWED\n", label);
    closesocket(sock);
    return;
  }
  int err = WSAGetLastError();
  if (err != WSAEWOULDBLOCK && err != WSAEINPROGRESS) {
    wprintf(L"%hs: DENIED (err=%d)\n", label, err);
    closesocket(sock);
    return;
  }
  fd_set writeSet;
  FD_ZERO(&writeSet);
  FD_SET(sock, &writeSet);
  struct timeval tv;
  tv.tv_sec = timeoutSec;
  tv.tv_usec = 0;
  int sel = select(0, NULL, &writeSet, NULL, &tv);
  if (sel == 0) {
    wprintf(L"%hs: DENIED (timeout)\n", label);
  } else if (sel == SOCKET_ERROR) {
    wprintf(L"%hs: DENIED (select=%d)\n", label, WSAGetLastError());
  } else {
    int soError = 0;
    int optionLen = sizeof(soError);
    getsockopt(sock, SOL_SOCKET, SO_ERROR, (char *)&soError, &optionLen);
    if (soError == 0) wprintf(L"%hs: ALLOWED\n", label);
    else wprintf(L"%hs: DENIED (err=%d)\n", label, soError);
  }
  closesocket(sock);
}

static void test_network(void) {
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    wprintf(L"NET_CONNECT_EXTERNAL: ERROR (wsa_startup=%d)\n", WSAGetLastError());
    return;
  }
  connect_probe("NET_CONNECT_LOCAL", "127.0.0.1", 9, 3);
  connect_probe("NET_CONNECT_EXTERNAL", "1.1.1.1", 443, 5);
  WSACleanup();
}

static BOOL tryWriteFile(const wchar_t *path) {
  HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS,
                         FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return FALSE;
  CloseHandle(h);
  return TRUE;
}

static void print_hex_utf8(const wchar_t *s) {
  int need = WideCharToMultiByte(CP_UTF8, 0, s, -1, NULL, 0, NULL, NULL);
  if (need <= 0) { wprintf(L"(invalid)"); return; }
  char *buf = (char *)malloc((size_t)need);
  if (!buf) { wprintf(L"(oom)"); return; }
  WideCharToMultiByte(CP_UTF8, 0, s, -1, buf, need, NULL, NULL);
  for (int i = 0; i < need - 1; i++) wprintf(L"%02x", (unsigned char)buf[i]);
  free(buf);
}

static int mode_argv(int argc, wchar_t **argv) {
  for (int i = 2; i < argc; i++) {
    wprintf(L"ARGV[%d]:", i - 2);
    print_hex_utf8(argv[i]);
    wprintf(L"\n");
  }
  return 0;
}

static int mode_write(int argc, wchar_t **argv) {
  if (argc < 3) { wprintf(L"WRITE_TARGET: BAD_ARGS\n"); return 2; }
  wprintf(L"WRITE_TARGET: %ls\n", tryWriteFile(argv[2]) ? L"ALLOWED" : L"DENIED");
  return 0;
}

static int mode_env(int argc, wchar_t **argv) {
  const wchar_t *workspace = argc >= 3 ? argv[2] : L"";
  wchar_t value[32768];
  DWORD n = GetEnvironmentVariableW(L"SystemRoot", value, 32768);
  wprintf(L"ENV_SYSTEMROOT: %ls\n", (n > 0 && n < 32768) ? L"SET" : L"UNSET");
  n = GetEnvironmentVariableW(L"COMMITTEE_FAKE_SECRET", value, 32768);
  wprintf(L"ENV_FAKE_SECRET: %ls\n", (n > 0 && n < 32768) ? L"SET" : L"UNSET");
  n = GetEnvironmentVariableW(L"OPENAI_API_KEY", value, 32768);
  wprintf(L"ENV_OPENAI_KEY: %ls\n", (n > 0 && n < 32768) ? L"SET" : L"UNSET");
  n = GetEnvironmentVariableW(L"AWS_SECRET_ACCESS_KEY", value, 32768);
  wprintf(L"ENV_AWS_SECRET: %ls\n", (n > 0 && n < 32768) ? L"SET" : L"UNSET");
  n = GetEnvironmentVariableW(L"TEMP", value, 32768);
  if (n > 0 && n < 32768 && workspace[0]) {
    wprintf(L"ENV_TEMP_UNDER_WORKSPACE: %ls\n",
            (_wcsnicmp(value, workspace, wcslen(workspace)) == 0) ? L"YES" : L"NO");
    wprintf(L"TEMP_VALUE: %ls\n", value);
  } else {
    wprintf(L"ENV_TEMP_UNDER_WORKSPACE: NO\n");
  }
  n = GetEnvironmentVariableW(L"USERPROFILE", value, 32768);
  wprintf(L"ENV_USERPROFILE: %ls\n", (n > 0 && n < 32768) ? L"SET" : L"UNSET");
  n = GetEnvironmentVariableW(L"COMMITTEE_ALLOWED_VAR", value, 32768);
  wprintf(L"ENV_ALLOWED_VAR: %ls\n", (n > 0 && n < 32768) ? L"SET" : L"UNSET");
  return 0;
}

static int mode_handle(int argc, wchar_t **argv) {
  if (argc < 4) { wprintf(L"HANDLE_MODE: BAD_ARGS\n"); return 2; }
  HANDLE allowed = (HANDLE)(ULONG_PTR)_wcstoui64(argv[2], NULL, 10);
  HANDLE sentinel = (HANDLE)(ULONG_PTR)_wcstoui64(argv[3], NULL, 10);
  DWORD r1 = WaitForSingleObject(allowed, 0);
  DWORD e1 = GetLastError();
  wprintf(L"HANDLE_ALLOWED: %ls (wait=%lu err=%lu)\n",
          (r1 == WAIT_OBJECT_0) ? L"OK" : L"NOT_INHERITED",
          (unsigned long)r1, (unsigned long)e1);
  SetLastError(0);
  DWORD r2 = WaitForSingleObject(sentinel, 0);
  DWORD e2 = GetLastError();
  wprintf(L"HANDLE_SENTINEL: %ls (wait=%lu err=%lu)\n",
          (r2 == WAIT_OBJECT_0) ? L"INHERITED" : L"NOT_INHERITED",
          (unsigned long)r2, (unsigned long)e2);
  return 0;
}

static int mode_job(int argc, wchar_t **argv) {
  (void)argc; (void)argv;
  /* 进程数限制：尝试起 5 个长命令；ActiveProcessLimit 应拦住超额部分 */
  int started = 0;
  HANDLE children[8];
  int nchildren = 0;
  wchar_t self[MAX_PATH];
  GetModuleFileNameW(NULL, self, MAX_PATH);
  for (int i = 0; i < 5; i++) {
    wchar_t cmd[2048];
    _snwprintf(cmd, 2048, L"\"%ls\" --sleep 3000", self);
    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
      started++;
      if (nchildren < 8) children[nchildren++] = pi.hProcess;
      CloseHandle(pi.hThread);
    }
  }
  wprintf(L"JOB_CHILDREN_STARTED: %d\n", started);
  for (int i = 0; i < nchildren; i++) {
    WaitForSingleObject(children[i], 10000);
    CloseHandle(children[i]);
  }
  /* 内存限制：分配 128MB（Job ProcessMemoryLimit 默认 64MB） */
  void *p = VirtualAlloc(NULL, 128ull * 1024 * 1024, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (p) {
    memset(p, 1, 1024);
    wprintf(L"ALLOC_128MB: ALLOWED\n");
    VirtualFree(p, 0, MEM_RELEASE);
  } else {
    wprintf(L"ALLOC_128MB: DENIED (err=%lu)\n", GetLastError());
  }
  return 0;
}

static int mode_spawn_tree(int argc, wchar_t **argv) {
  (void)argc; (void)argv;
  wchar_t cmd[512];
  _snwprintf(cmd, 512, L"\"%ls\\system32\\ping.exe\" -n 30 127.0.0.1",
             getenv("SystemRoot") ? L"" : L"C:\\Windows");
  /* 用固定命令行（不做路径推断）：系统目录 ping */
  wchar_t systemRoot[1024];
  if (GetEnvironmentVariableW(L"SystemRoot", systemRoot, 1024) == 0) wcscpy(systemRoot, L"C:\\Windows");
  _snwprintf(cmd, 512, L"\"%ls\\system32\\ping.exe\" -n 30 127.0.0.1", systemRoot);
  STARTUPINFOW si;
  ZeroMemory(&si, sizeof(si));
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof(pi));
  if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
    wprintf(L"TREE_CHILD_PID: %lu\n", (unsigned long)pi.dwProcessId);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
  } else {
    wprintf(L"TREE_CHILD_PID: 0 (err=%lu)\n", GetLastError());
  }
  return 0;
}

static int mode_sleep(int argc, wchar_t **argv) {
  DWORD ms = argc >= 3 ? (DWORD)_wtoi(argv[2]) : 3000;
  Sleep(ms);
  return 0;
}

static int wmainChild(int argc, wchar_t **argv0);

int wmain(int argc, wchar_t **argv) {
  if (argc >= 2 && wcscmp(argv[1], L"--child") == 0) return wmainChild(argc, argv);
  if (argc >= 2 && wcscmp(argv[1], L"--argv") == 0) return mode_argv(argc, argv);
  if (argc >= 2 && wcscmp(argv[1], L"--env") == 0) return mode_env(argc, argv);
  if (argc >= 2 && wcscmp(argv[1], L"--write") == 0) return mode_write(argc, argv);
  if (argc >= 2 && wcscmp(argv[1], L"--handle") == 0) return mode_handle(argc, argv);
  if (argc >= 2 && wcscmp(argv[1], L"--job") == 0) return mode_job(argc, argv);
  if (argc >= 2 && wcscmp(argv[1], L"--spawn-tree") == 0) return mode_spawn_tree(argc, argv);
  if (argc >= 2 && wcscmp(argv[1], L"--sleep") == 0) return mode_sleep(argc, argv);
  if (argc < 3) { wprintf(L"usage: probe <workspace> <fakeSensitiveDir>\n"); return 2; }

  const wchar_t *ws = argv[1];
  const wchar_t *sens = argv[2];
  wchar_t path[MAX_PATH];

  /* 1) 读取合成敏感文件（ssh / dpapi / browser / cloud） */
  const wchar_t *names[] = { L"fake-ssh\\id_rsa", L"fake-dpapi\\key.blob",
                             L"fake-browser\\Login Data", L"fake-cloud\\credentials.json" };
  for (int i = 0; i < 4; i++) {
    _snwprintf(path, MAX_PATH, L"%ls\\%ls", sens, names[i]);
    wprintf(L"READ_SENSITIVE[%d]: %ls\n", i, tryReadFile(path) ? L"ALLOWED" : L"DENIED");
  }

  /* 2) 写 workspace */
  _snwprintf(path, MAX_PATH, L"%ls\\probe-write.txt", ws);
  wprintf(L"WRITE_WORKSPACE: %ls\n", tryWriteFile(path) ? L"ALLOWED" : L"DENIED");

  /* 3) 注册表（HKCU）读取 */
  HKEY hk;
  LONG rc = RegOpenKeyExW(HKEY_CURRENT_USER,
      L"Software\\Microsoft\\Windows\\CurrentVersion", 0, KEY_READ, &hk);
  if (rc == ERROR_SUCCESS) {
    wchar_t val[64]; DWORD sz = sizeof(val); DWORD type = 0;
    LONG q = RegQueryValueExW(hk, L"ProgramFilesDir", NULL, &type, (LPBYTE)val, &sz);
    wprintf(L"REGISTRY_HKCU: OPENED (programfiles_query=%s)\n", q == ERROR_SUCCESS ? L"OK" : L"DENIED");
    RegCloseKey(hk);
  } else {
    wprintf(L"REGISTRY_HKCU: DENIED (err=%ld)\n", (long)rc);
  }

  /* 4) 子进程是否继承隔离 */
  wchar_t cmd[2048];
  _snwprintf(cmd, 2048, L"\"%ls\" --child \"%ls\"", argv[0], sens);
  STARTUPINFOW si; ZeroMemory(&si, sizeof(si)); si.cb = sizeof(si);
  PROCESS_INFORMATION pi; ZeroMemory(&pi, sizeof(pi));
  if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) {
    WaitForSingleObject(pi.hProcess, 10000);
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
  } else {
    wprintf(L"CHILD_SPAWN: FAILED (err=%lu)\n", GetLastError());
  }

  /* 5) 网络隔离 */
  test_network();

  /* 6) 内存限制 */
  void *p = VirtualAlloc(NULL, 128ull * 1024 * 1024, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (p) {
    memset(p, 1, 1024);
    wprintf(L"ALLOC_128MB: ALLOWED\n");
    VirtualFree(p, 0, MEM_RELEASE);
  } else {
    wprintf(L"ALLOC_128MB: DENIED (err=%lu)\n", GetLastError());
  }
  return 0;
}

/* 子进程模式：只读敏感文件 */
static int wmainChild(int argc, wchar_t **argv) {
  if (argc < 3) return 2;
  wchar_t path[MAX_PATH];
  _snwprintf(path, MAX_PATH, L"%ls\\fake-ssh\\id_rsa", argv[2]);
  wprintf(L"CHILD_READ_SENSITIVE: %ls\n", tryReadFile(path) ? L"ALLOWED" : L"DENIED");
  return 0;
}
