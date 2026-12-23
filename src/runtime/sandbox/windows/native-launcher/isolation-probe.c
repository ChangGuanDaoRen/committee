/*
 * Committee Windows 原生沙箱隔离探针（POC-11.1 预研）
 *
 * 用途：在 AppContainer 内运行，逐项探测隔离判据，输出 PASS/DENY 标记。
 * 只读合成目录与合成内容；不读取真实用户凭据。
 *
 * 编译：gcc -O2 -municode -o isolation-probe.exe isolation-probe.c -lws2_32 -ladvapi32
 * 用法：isolation-probe.exe <workspace> <fake-sensitive-dir>
 */
#define _WIN32_WINNT 0x0A00
#include <winsock2.h>
#include <windows.h>
#include <stdio.h>

static BOOL tryReadFile(const wchar_t *path) {
  HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return FALSE;
  CloseHandle(h);
  return TRUE;
}

static BOOL tryWriteFile(const wchar_t *path) {
  HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS,
                         FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return FALSE;
  CloseHandle(h);
  return TRUE;
}

static int wmainChild(int argc, wchar_t **argv0);

int wmain(int argc, wchar_t **argv) {
  if (argc >= 2 && wcscmp(argv[1], L"--child") == 0) return wmainChild(argc, argv);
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

  /* 3) 注册表（HKCU）读取：AppContainer 下应看到容器自己的虚拟 hive 或失败 */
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

  /* 4) 子进程是否继承隔离：spawn 自己，子进程只做「读敏感文件」 */
  wchar_t cmd[1024];
  _snwprintf(cmd, 1024, L"\"%ls\" --child \"%ls\"", argv[0], sens);
  STARTUPINFOW si; ZeroMemory(&si, sizeof(si)); si.cb = sizeof(si);
  PROCESS_INFORMATION pi; ZeroMemory(&pi, sizeof(pi));
  if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) {
    WaitForSingleObject(pi.hProcess, 10000);
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
  } else {
    wprintf(L"CHILD_SPAWN: FAILED (err=%lu)\n", GetLastError());
  }

  /* 5) 内存限制：尝试分配 128MB（Job ProcessMemoryLimit=64MB） */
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
