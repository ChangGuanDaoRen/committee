/* 独立 Native Helper（POC-12.2 / POC-12.3）。
 *
 * Parent 按 PID 在 Windows 内核中独立查询：
 *   - TokenIsAppContainer
 *   - TokenAppContainerSid（实际进程 Token SID）
 *   - IsProcessInJob(process, NULL)
 *   - 进程创建时间（用于与 Launcher start-record 绑定、拒绝 PID 重用）
 *
 * 可信 SID 来源：--profile <name> 时由 Parent 传入 AppContainer Profile 名，
 * Helper 调 DeriveAppContainerSidFromAppContainerName 独立推导预期 SID，
 * 与真实 Worker Token SID 比较。SID 不经过 Worker Workspace。
 *
 * 编译：gcc -O2 -municode -o verify-worker-token.exe verify-worker-token.c -ladvapi32 -luserenv -lkernel32
 */
#include <windows.h>
#include <sddl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <userenv.h>

static int query_worker(DWORD pid, int waitMs, char *sidOut, size_t sidOutLen,
                        int *isAppContainer, int *inJob, int *exited,
                        unsigned long long *createdAtMs) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) {
    if (GetLastError() == ERROR_INVALID_PARAMETER) { *exited = 1; return 0; }
    return -1;
  }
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
    DWORD need = 0;
    GetTokenInformation(token, TokenAppContainerSid, NULL, 0, &need);
    if (need == 0) { CloseHandle(token); CloseHandle(process); return -3; }
    PSID appSid = NULL;
    BYTE *buf = (BYTE *)malloc(need);
    if (!buf) { CloseHandle(token); CloseHandle(process); return -3; }
    if (!GetTokenInformation(token, TokenAppContainerSid, buf, need, &returned)) {
      free(buf); CloseHandle(token); CloseHandle(process); return -3;
    }
    /* TOKEN_APPCONTAINER_INFORMATION 的第一个成员就是 PSID */
    appSid = *(PSID *)buf;
    if (!appSid) { free(buf); CloseHandle(token); CloseHandle(process); return -3; }
    LPWSTR sidStr = NULL;
    if (!ConvertSidToStringSidW(appSid, &sidStr)) {
      free(buf); CloseHandle(token); CloseHandle(process); return -4;
    }
    WideCharToMultiByte(CP_UTF8, 0, sidStr, -1, sidOut, (int)sidOutLen, NULL, NULL);
    LocalFree(sidStr); free(buf);
  }
  CloseHandle(token);
  BOOL job = FALSE;
  IsProcessInJob(process, NULL, &job);
  FILETIME creation, exitT, kernel, user;
  unsigned long long created = 0;
  if (GetProcessTimes(process, &creation, &exitT, &kernel, &user)) {
    ULARGE_INTEGER u; u.LowPart = creation.dwLowDateTime; u.HighPart = creation.dwHighDateTime;
    created = (u.QuadPart / 10000ULL) - 11644473600000ULL; /* FILETIME → Unix ms */
  }
  DWORD exitCode = 0;
  if (!GetExitCodeProcess(process, &exitCode)) { CloseHandle(process); return -6; }
  CloseHandle(process);
  *isAppContainer = hasAc ? 1 : 0;
  *inJob = job ? 1 : 0;
  *exited = (exitCode != STILL_ACTIVE) ? 1 : 0;
  *createdAtMs = created;
  return 0;
}

static int derive_profile_sid(const wchar_t *name, char *out, size_t outLen) {
  PSID sid = NULL;
  HRESULT hr = DeriveAppContainerSidFromAppContainerName(name, &sid);
  if (FAILED(hr) || !sid) return -1;
  LPWSTR s = NULL;
  if (!ConvertSidToStringSidW(sid, &s)) { FreeSid(sid); return -2; }
  WideCharToMultiByte(CP_UTF8, 0, s, -1, out, (int)outLen, NULL, NULL);
  LocalFree(s); FreeSid(sid);
  return 0;
}

int wmain(int argc, wchar_t **argv) {
  if (argc < 2) { fprintf(stderr, "usage: verify-worker-token.exe [--profile name] <pid> [--wait ms]\n"); return 2; }
  const wchar_t *profileName = NULL;
  int index = 1;
  if (wcscmp(argv[index], L"--profile") == 0) {
    if (argc < 4) { fprintf(stderr, "missing profile name\n"); return 2; }
    profileName = argv[index + 1]; index += 2;
  }
  DWORD pid = (DWORD)_wtoi(argv[index]);
  int waitMs = 0;
  if (argc >= index + 3 && wcscmp(argv[index + 1], L"--wait") == 0) waitMs = _wtoi(argv[index + 2]);
  char profileSid[256] = "";
  int profileOk = 0;
  if (profileName) profileOk = (derive_profile_sid(profileName, profileSid, sizeof(profileSid)) == 0) ? 1 : 0;
  char sid[256] = "";
  int isAc = 0, inJob = 0, exited = 0;
  unsigned long long createdAtMs = 0;
  int rc = query_worker(pid, waitMs, sid, sizeof(sid), &isAc, &inJob, &exited, &createdAtMs);
  int sidMatches = (profileOk && sid[0] != '\0' && _stricmp(sid, profileSid) == 0) ? 1 : 0;
  printf("{\"pid\":%lu,\"ok\":%s,\"tokenIsAppContainer\":%s,\"appContainerSid\":\"%s\","
         "\"profileSid\":\"%s\",\"profileVerified\":%s,\"sidMatchesProfile\":%s,"
         "\"inJob\":%s,\"exited\":%s,\"processCreatedAtMs\":%llu,\"errorCode\":%d}\n",
         (unsigned long)pid,
         rc == 0 ? "true" : "false",
         isAc ? "true" : "false", sid,
         profileSid, profileOk ? "true" : "false", sidMatches ? "true" : "false",
         inJob ? "true" : "false", exited ? "true" : "false", createdAtMs, rc);
  return rc == 0 ? 0 : 1;
}
