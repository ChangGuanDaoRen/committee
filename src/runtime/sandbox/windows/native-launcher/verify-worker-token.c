/* 独立 Native Helper（POC-12.2）。
 *
 * 由 Parent 调用，按 Worker PID 在 Windows 内核中独立查询：
 *   - TokenIsAppContainer
 *   - TokenAppContainerSid（实际进程 Token SID）
 *   - IsProcessInJob(process, NULL)（是否处于任意 Job）
 *   - 进程退出状态（可选 --wait）
 * 输出严格 JSON 到 stdout；查询失败一律 fail-closed（非零退出，不伪造 true）。
 *
 * 编译：gcc -O2 -municode -o verify-worker-token.exe verify-worker-token.c -ladvapi32 -lkernel32
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <sddl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int query_worker(DWORD pid, int waitMs, char *sidOut, size_t sidOutLen,
                        int *isAppContainer, int *inJob, int *exited) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) {
    DWORD err = GetLastError();
    if (err == ERROR_INVALID_PARAMETER) { *exited = 1; return 0; }
    return -1;
  }
  /* 显式区分「已退出」和「进程仍存活但非 AppContainer」 */
  if (waitMs > 0) {
    DWORD w = WaitForSingleObject(process, (DWORD)waitMs);
    if (w == WAIT_OBJECT_0) { CloseHandle(process); *exited = 1; return 0; }
    if (w != WAIT_TIMEOUT) { CloseHandle(process); return -1; }
  }
  HANDLE token = NULL;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) { CloseHandle(process); return -1; }
  DWORD isAc = 0, returned = 0;
  BOOL hasAc = GetTokenInformation(token, TokenIsAppContainer, &isAc, sizeof(isAc), &returned) && isAc != 0;
  if (hasAc) {
    TOKEN_APPCONTAINER_INFORMATION info;
    ZeroMemory(&info, sizeof(info));
    if (!GetTokenInformation(token, TokenAppContainerSid, &info, sizeof(info), &returned) || !info.TokenAppContainer) {
      CloseHandle(token); CloseHandle(process); return -3;
    }
    LPWSTR sidStr = NULL;
    if (!ConvertSidToStringSidW(info.TokenAppContainer, &sidStr)) {
      CloseHandle(token); CloseHandle(process); return -4;
    }
    WideCharToMultiByte(CP_UTF8, 0, sidStr, -1, sidOut, (int)sidOutLen, NULL, NULL);
    LocalFree(sidStr);
  }
  CloseHandle(token);
  BOOL job = FALSE;
  IsProcessInJob(process, NULL, &job);
  DWORD exitCode = 0;
  if (!GetExitCodeProcess(process, &exitCode)) { CloseHandle(process); return -6; }
  CloseHandle(process);
  if (exitCode == STILL_ACTIVE && !hasAc) { *exited = 0; return 0; }
  *isAppContainer = hasAc ? 1 : 0;
  *inJob = job ? 1 : 0;
  *exited = exitCode != STILL_ACTIVE ? 1 : 0;
  return 0;
}

int wmain(int argc, wchar_t **argv) {
  if (argc < 2) { fprintf(stderr, "usage: verify-worker-token.exe <pid> [--wait ms]\n"); return 2; }
  DWORD pid = (DWORD)_wtoi(argv[1]);
  int waitMs = 0;
  if (argc >= 4 && wcscmp(argv[2], L"--wait") == 0) waitMs = _wtoi(argv[3]);
  char sid[256] = "";
  int isAc = 0, inJob = 0, exited = 0;
  int rc = query_worker(pid, waitMs, sid, sizeof(sid), &isAc, &inJob, &exited);
  printf("{\"pid\":%lu,\"ok\":%s,\"tokenIsAppContainer\":%s,\"appContainerSid\":\"%s\","
         "\"inJob\":%s,\"exited\":%s,\"errorCode\":%d}\n",
         (unsigned long)pid,
         rc == 0 ? "true" : "false",
         isAc ? "true" : "false", sid, inJob ? "true" : "false",
         exited ? "true" : "false", rc);
  return rc == 0 ? 0 : 1;
}
