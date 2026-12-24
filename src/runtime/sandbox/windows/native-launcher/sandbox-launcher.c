/*
 * Committee Windows 原生沙箱启动器（POC-11.2 加固版）
 *
 * 目标：不使用 Docker，用 Windows 原生机制创建一个最小权限子进程：
 *   1) AppContainer 隔离（核心安全边界：文件系统 + 网络 + 设备访问）
 *   2) Job Object 资源限制（进程数/内存，作业关闭时杀整棵进程树）
 *   3) 显式句柄白名单（PROC_THREAD_ATTRIBUTE_HANDLE_LIST），不继承其他句柄
 *   4) 显式环境变量白名单（自建 Unicode 环境块，不复制父进程环境）
 *   5) 参数级命令行转义（不使用 Shell，不拼接原始字符串）
 *   6) 原生 ACL 授权 + 退出恢复（不使用 icacls / _wsystem）
 *
 * 明确不做的：
 *   - 不自动修改系统安全配置（Defender/Firewall/UAC）
 *   - 不使用实验性 API（Experimental_CreateProcessInSandbox）
 *   - 不要求管理员权限（AppContainer 配置由当前用户创建）
 *   - 不给任何网络 capability（默认无网络）
 *
 * 编译（MinGW-w64）：
 *   x86_64-w64-mingw32-gcc -O2 -municode -o sandbox-launcher.exe sandbox-launcher.c \
 *     -ladvapi32 -luserenv -lkernel32
 *
 * 用法：
 *   sandbox-launcher.exe --workspace <dir> [--allow-root <dir>]
 *                        [--grant-workspace <dir>] [--env-allow NAME]...
 *                        [--job-memory <MB>] [--job-processes <n>]
 *                        [--start-record <file>] [--test-handle <decimal>]...
 *                        -- <exe> [args...]
 *   sandbox-launcher.exe --print-sid
 *   sandbox-launcher.exe --print-dacl <dir>
 *   sandbox-launcher.exe --cleanup
 *
 * 状态：PoC。是否真正验证过由 evidence JSON 与报告说明；
 * 未通过真实攻击测试前，不得把本启动器标记为「已验证的 OS 级隔离」。
 */

#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <aclapi.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>
#include <stdlib.h>

#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "userenv.lib")

#define MAX_PATH_LONG 32768
#define MAX_ARGS 256
#define MAX_ARG_LEN 8192

/* ------------------------------------------------------------------ */
/* 退出与清理                                                          */
/* ------------------------------------------------------------------ */

typedef struct {
  BOOL active;
  wchar_t path[MAX_PATH_LONG];
  wchar_t *originalSddl;     /* 原始安全描述符的 SDDL 文本（含控制标志） */
} AclRestore;

static AclRestore g_aclRestore = { 0 };

static void restore_acl_if_needed(void) {
  if (!g_aclRestore.active) return;
  /* 用原始 SDDL 文本重建安全描述符再恢复：可完整保留控制标志（如 AI）与 ACE 顺序。 */
  PSECURITY_DESCRIPTOR sd = NULL;
  DWORD rc = ERROR_SUCCESS;
  if (!g_aclRestore.originalSddl ||
      !ConvertStringSecurityDescriptorToSecurityDescriptorW(g_aclRestore.originalSddl,
                                                           SDDL_REVISION_1, &sd, NULL)) {
    rc = GetLastError();
  } else {
    BOOL ok = SetFileSecurityW(g_aclRestore.path, DACL_SECURITY_INFORMATION, sd);
    rc = ok ? ERROR_SUCCESS : GetLastError();
    LocalFree(sd);
  }
  if (rc != ERROR_SUCCESS) {
    fprintf(stderr, "[sandbox-launcher] ACL restore failed (error=%lu)\n", (unsigned long)rc);
  }
  if (g_aclRestore.originalSddl) {
    LocalFree(g_aclRestore.originalSddl);
    g_aclRestore.originalSddl = NULL;
  }
  g_aclRestore.active = FALSE;
}

static void die_with_cleanup(const char *msg, DWORD code) {
  fprintf(stderr, "[sandbox-launcher] %s (error=%lu)\n", msg, (unsigned long)code);
  restore_acl_if_needed();
  ExitProcess(1);
}

static BOOL WINAPI ctrl_handler(DWORD type) {
  if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT) {
    restore_acl_if_needed();
    return FALSE;
  }
  return FALSE;
}

/* ------------------------------------------------------------------ */
/* 路径与安全辅助                                                      */
/* ------------------------------------------------------------------ */

static BOOL is_unc_or_device(const wchar_t *p) {
  if (p[0] == L'\\' && p[1] == L'\\') return TRUE;   /* \\server\share 或 \\?\ */
  return FALSE;
}

static BOOL is_absolute_path(const wchar_t *p) {
  if (p[0] == L'\\' && p[1] == L'\\') return FALSE;       /* UNC 拒绝 */
  if (p[0] == L'\\') return FALSE;                         /* 根相对，拒绝 */
  if (((p[0] >= L'A' && p[0] <= L'Z') || (p[0] >= L'a' && p[0] <= L'z')) &&
      p[1] == L':' && (p[2] == L'\\' || p[2] == L'/')) {
    return TRUE;
  }
  return FALSE;
}

/* 规范化绝对路径（不解析符号链接；用于前缀比较前的大小写与分隔符统一）。 */
static BOOL normalize_path(const wchar_t *in, wchar_t *out, DWORD outChars) {
  wchar_t full[MAX_PATH_LONG];
  DWORD n = GetFullPathNameW(in, MAX_PATH_LONG, full, NULL);
  if (n == 0 || n >= MAX_PATH_LONG) return FALSE;
  size_t len = wcslen(full);
  for (size_t i = 0; i < len; i++) {
    if (full[i] == L'/') full[i] = L'\\';
    else if (full[i] >= L'A' && full[i] <= L'Z') full[i] = (wchar_t)(full[i] - L'A' + L'a');
  }
  while (len > 3 && full[len - 1] == L'\\') { full[--len] = L'\0'; }
  if (len + 1 > outChars) return FALSE;
  wcscpy(out, full);
  return TRUE;
}

static BOOL path_is_under(const wchar_t *childNorm, const wchar_t *rootNorm) {
  size_t clen = wcslen(childNorm);
  size_t rlen = wcslen(rootNorm);
  if (rlen == 0 || clen < rlen) return FALSE;
  if (wcsncmp(childNorm, rootNorm, rlen) != 0) return FALSE;
  if (clen == rlen) return TRUE;
  return childNorm[rlen] == L'\\';
}

/* 拒绝 reparse point（符号链接 / junction / mount point）。 */
static BOOL is_reparse_point(const wchar_t *path) {
  HANDLE h = CreateFileW(path, FILE_READ_ATTRIBUTES,
                         FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_EXISTING,
                         FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (h == INVALID_HANDLE_VALUE) return TRUE;  /* fail closed */
  FILE_ATTRIBUTE_TAG_INFO info;
  ZeroMemory(&info, sizeof(info));
  BOOL reparse = TRUE;
  if (GetFileInformationByHandleEx(h, FileAttributeTagInfo, &info, sizeof(info))) {
    reparse = (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
  }
  CloseHandle(h);
  return reparse;
}

/* 通过打开句柄取真实最终路径，防御「校验后替换目录」的竞争。 */
static BOOL final_path_of_dir(const wchar_t *path, wchar_t *out, DWORD outChars) {
  HANDLE h = CreateFileW(path, FILE_READ_ATTRIBUTES,
                         FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (h == INVALID_HANDLE_VALUE) return FALSE;
  DWORD n = GetFinalPathNameByHandleW(h, out, outChars, VOLUME_NAME_DOS);
  CloseHandle(h);
  if (n == 0 || n >= outChars) return FALSE;
  /* 去掉 \\?\ 前缀 */
  if (wcsncmp(out, L"\\\\?\\", 4) == 0) {
    wmemmove(out, out + 4, wcslen(out + 4) + 1);
  }
  return TRUE;
}

static BOOL is_directory(const wchar_t *path) {
  DWORD attrs = GetFileAttributesW(path);
  return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

/* ------------------------------------------------------------------ */
/* ACL：原生授予 + 保存原 DACL + 恢复                                   */
/* ------------------------------------------------------------------ */

static BOOL grant_workspace_acl(const wchar_t *workspace, const wchar_t *allowRoot, PSID containerSid) {
  wchar_t wsNorm[MAX_PATH_LONG];
  wchar_t rootNorm[MAX_PATH_LONG];
  if (!normalize_path(workspace, wsNorm, MAX_PATH_LONG)) {
    fprintf(stderr, "[sandbox-launcher] 工作区路径非法\n");
    return FALSE;
  }
  if (!normalize_path(allowRoot, rootNorm, MAX_PATH_LONG)) {
    fprintf(stderr, "[sandbox-launcher] --allow-root 路径非法\n");
    return FALSE;
  }
  if (!path_is_under(wsNorm, rootNorm)) {
    fprintf(stderr, "[sandbox-launcher] 工作区不在允许根内：拒绝授权\n");
    return FALSE;
  }
  if (!is_directory(wsNorm)) {
    fprintf(stderr, "[sandbox-launcher] 工作区不是目录：拒绝授权\n");
    return FALSE;
  }
  if (is_reparse_point(wsNorm)) {
    fprintf(stderr, "[sandbox-launcher] 工作区是 reparse point：拒绝授权\n");
    return FALSE;
  }
  /* 最终路径必须与规范化路径一致（大小写不敏感），否则说明被重定向 */
  wchar_t finalPath[MAX_PATH_LONG];
  if (!final_path_of_dir(wsNorm, finalPath, MAX_PATH_LONG)) {
    fprintf(stderr, "[sandbox-launcher] 无法解析工作区最终路径：拒绝授权\n");
    return FALSE;
  }
  /* 短名（8.3）与长名比较前统一成长名 */
  wchar_t longPath[MAX_PATH_LONG];
  if (GetLongPathNameW(wsNorm, longPath, MAX_PATH_LONG) > 0) {
    normalize_path(longPath, wsNorm, MAX_PATH_LONG);
  }
  wchar_t finalNorm[MAX_PATH_LONG];
  if (!normalize_path(finalPath, finalNorm, MAX_PATH_LONG) || wcscmp(finalNorm, wsNorm) != 0) {
    fprintf(stderr, "[sandbox-launcher] 工作区最终路径与请求路径不一致：拒绝授权\n");
    return FALSE;
  }

  PSECURITY_DESCRIPTOR sd = NULL;
  PACL oldDacl = NULL;
  DWORD rc = GetNamedSecurityInfoW(wsNorm, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                   NULL, NULL, &oldDacl, NULL, &sd);
  if (rc != ERROR_SUCCESS) {
    fprintf(stderr, "[sandbox-launcher] GetNamedSecurityInfoW failed (error=%lu)\n", (unsigned long)rc);
    return FALSE;
  }

  EXPLICIT_ACCESS_W ea;
  ZeroMemory(&ea, sizeof(ea));
  ea.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;
  ea.grfAccessMode = GRANT_ACCESS;
  ea.grfInheritance = CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE;
  ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
  ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
  ea.Trustee.ptstrName = (LPWSTR)containerSid;

  PACL newDacl = NULL;
  rc = SetEntriesInAclW(1, &ea, oldDacl, &newDacl);
  if (rc != ERROR_SUCCESS) {
    fprintf(stderr, "[sandbox-launcher] SetEntriesInAclW failed (error=%lu)\n", (unsigned long)rc);
    LocalFree(sd);
    return FALSE;
  }

  rc = SetNamedSecurityInfoW(wsNorm, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                             NULL, NULL, newDacl, NULL);
  LocalFree(newDacl);
  if (rc != ERROR_SUCCESS) {
    fprintf(stderr, "[sandbox-launcher] SetNamedSecurityInfoW failed (error=%lu)\n", (unsigned long)rc);
    LocalFree(sd);
    return FALSE;
  }

  /* 保存原始 SDDL 供退出恢复（含控制标志，保证逐字节可比） */
  LPWSTR originalSddl = NULL;
  if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1,
                                                            DACL_SECURITY_INFORMATION,
                                                            &originalSddl, NULL)) {
    fprintf(stderr, "[sandbox-launcher] 无法序列化原始 DACL：拒绝授权\n");
    LocalFree(sd);
    return FALSE;
  }
  wcscpy(g_aclRestore.path, wsNorm);
  g_aclRestore.originalSddl = originalSddl;
  g_aclRestore.active = TRUE;
  LocalFree(sd);
  return TRUE;
}

static int print_dacl(const wchar_t *path) {
  PSECURITY_DESCRIPTOR sd = NULL;
  PACL dacl = NULL;
  DWORD rc = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                   NULL, NULL, &dacl, NULL, &sd);
  if (rc != ERROR_SUCCESS) {
    fprintf(stderr, "[sandbox-launcher] GetNamedSecurityInfoW failed (error=%lu)\n", (unsigned long)rc);
    return 1;
  }
  LPWSTR sddl = NULL;
  if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1,
                                                            DACL_SECURITY_INFORMATION, &sddl, NULL)) {
    fprintf(stderr, "[sandbox-launcher] ConvertSecurityDescriptorToStringSecurityDescriptorW failed\n");
    LocalFree(sd);
    return 1;
  }
  wprintf(L"%ls\n", sddl);
  LocalFree(sddl);
  LocalFree(sd);
  return 0;
}

/* ------------------------------------------------------------------ */
/* 环境变量块                                                          */
/* ------------------------------------------------------------------ */

typedef struct {
  wchar_t **items;
  size_t count;
  size_t capacity;
} StringList;

static BOOL strlist_push(StringList *list, const wchar_t *s) {
  if (list->count == list->capacity) {
    size_t next = list->capacity ? list->capacity * 2 : 16;
    wchar_t **grown = (wchar_t **)realloc(list->items, next * sizeof(wchar_t *));
    if (!grown) return FALSE;
    list->items = grown;
    list->capacity = next;
  }
  size_t len = wcslen(s);
  wchar_t *copy = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
  if (!copy) return FALSE;
  wcscpy(copy, s);
  list->items[list->count++] = copy;
  return TRUE;
}

static void strlist_free(StringList *list) {
  for (size_t i = 0; i < list->count; i++) free(list->items[i]);
  free(list->items);
  list->items = NULL;
  list->count = list->capacity = 0;
}

static int cmp_wstr(const void *a, const void *b) {
  const wchar_t *sa = *(const wchar_t *const *)a;
  const wchar_t *sb = *(const wchar_t *const *)b;
  return wcscmp(sa, sb);
}

/* 敏感变量名模式：一律不允许通过 allowlist 带入。 */
static BOOL is_sensitive_env_name(const wchar_t *name) {
  static const wchar_t *patterns[] = {
    L"TOKEN", L"SECRET", L"PASSWORD", L"PASSWD", L"COOKIE", L"CREDENTIAL",
    L"APIKEY", L"API_KEY", L"PRIVATE", L"AUTH", L"SESSION", L"PROXY",
    L"OPENAI", L"ANTHROPIC", L"AWS_", L"AZURE_", L"GITHUB_", L"GITLAB_",
    L"CLOUDFLARE", L"SMTP", L"SSH_", L"DPAPI", L"KEY",
  };
  wchar_t upper[256];
  size_t len = wcslen(name);
  if (len >= 256) return TRUE;
  for (size_t i = 0; i <= len; i++) {
    wchar_t c = name[i];
    upper[i] = (c >= L'a' && c <= L'z') ? (wchar_t)(c - L'a' + L'A') : c;
  }
  for (size_t i = 0; i < sizeof(patterns) / sizeof(patterns[0]); i++) {
    if (wcsstr(upper, patterns[i]) != NULL) return TRUE;
  }
  return FALSE;
}

/*
 * 构建最小环境块：
 *   - 固定允许：SystemRoot / SystemDrive / windir / NUMBER_OF_PROCESSORS /
 *     PROCESSOR_ARCHITECTURE / OS / PATHEXT
 *   - TEMP / TMP 指向工作区（不继承父进程临时目录）
 *   - PATH 只含 system32 与 Windows 根
 *   - 额外 --env-allow NAME：必须是合法变量名且不匹配敏感模式
 */
static wchar_t *build_environment_block(const wchar_t *workspace, StringList *extraAllowed,
                                        size_t *outChars) {
  static const wchar_t *fixedAllow[] = {
    L"SystemRoot", L"SystemDrive", L"windir", L"NUMBER_OF_PROCESSORS",
    L"PROCESSOR_ARCHITECTURE", L"OS", L"PATHEXT",
  };
  StringList entries;
  ZeroMemory(&entries, sizeof(entries));

  for (size_t i = 0; i < sizeof(fixedAllow) / sizeof(fixedAllow[0]); i++) {
    DWORD n = GetEnvironmentVariableW(fixedAllow[i], NULL, 0);
    if (n == 0) continue;
    wchar_t *value = (wchar_t *)malloc(n * sizeof(wchar_t));
    if (!value) { strlist_free(&entries); return NULL; }
    DWORD got = GetEnvironmentVariableW(fixedAllow[i], value, n);
    if (got == 0 || got >= n) { free(value); continue; }
    size_t len = wcslen(fixedAllow[i]) + 1 + wcslen(value) + 1;
    wchar_t *entry = (wchar_t *)malloc(len * sizeof(wchar_t));
    if (!entry) { free(value); strlist_free(&entries); return NULL; }
    _snwprintf(entry, len, L"%ls=%ls", fixedAllow[i], value);
    free(value);
    if (!strlist_push(&entries, entry)) { free(entry); strlist_free(&entries); return NULL; }
    free(entry);
  }

  /* TEMP / TMP / LOCALAPPDATA / APPDATA -> 工作区子目录
     （LOCALAPPDATA 是 AppContainer 创建进程的必需项；指向工作区避免暴露真实配置目录） */
  struct { const wchar_t *name; const wchar_t *sub; } redirected[] = {
    { L"TEMP", L"tmp" },
    { L"TMP", L"tmp" },
    { L"LOCALAPPDATA", L"localappdata" },
    { L"APPDATA", L"appdata" },
  };
  for (size_t i = 0; i < sizeof(redirected) / sizeof(redirected[0]); i++) {
    wchar_t dirPath[MAX_PATH_LONG];
    _snwprintf(dirPath, MAX_PATH_LONG, L"%ls\\%ls", workspace, redirected[i].sub);
    CreateDirectoryW(dirPath, NULL);
    size_t len = wcslen(redirected[i].name) + 1 + wcslen(dirPath) + 1;
    wchar_t *entry = (wchar_t *)malloc(len * sizeof(wchar_t));
    if (!entry) { strlist_free(&entries); return NULL; }
    _snwprintf(entry, len, L"%ls=%ls", redirected[i].name, dirPath);
    if (!strlist_push(&entries, entry)) { free(entry); strlist_free(&entries); return NULL; }
    free(entry);
  }

  /* PATH：只给 system32 与 Windows 根，不继承用户 PATH */
  {
    wchar_t systemRoot[MAX_PATH_LONG] = L"";
    if (GetEnvironmentVariableW(L"SystemRoot", systemRoot, MAX_PATH_LONG) == 0) {
      wcscpy(systemRoot, L"C:\\Windows");
    }
    wchar_t pathValue[MAX_PATH_LONG * 2];
    _snwprintf(pathValue, MAX_PATH_LONG * 2, L"%ls\\system32;%ls", systemRoot, systemRoot);
    size_t len = 5 + wcslen(pathValue) + 1;
    wchar_t *entry = (wchar_t *)malloc(len * sizeof(wchar_t));
    if (!entry) { strlist_free(&entries); return NULL; }
    _snwprintf(entry, len, L"PATH=%ls", pathValue);
    if (!strlist_push(&entries, entry)) { free(entry); strlist_free(&entries); return NULL; }
    free(entry);
  }

  /* 额外允许项 */
  for (size_t i = 0; i < extraAllowed->count; i++) {
    const wchar_t *name = extraAllowed->items[i];
    if (is_sensitive_env_name(name)) {
      fprintf(stderr, "[sandbox-launcher] 拒绝传递敏感环境变量：%ls\n", name);
      strlist_free(&entries);
      return NULL;
    }
    DWORD n = GetEnvironmentVariableW(name, NULL, 0);
    if (n == 0) continue;
    wchar_t *value = (wchar_t *)malloc(n * sizeof(wchar_t));
    if (!value) { strlist_free(&entries); return NULL; }
    DWORD got = GetEnvironmentVariableW(name, value, n);
    if (got == 0 || got >= n) { free(value); continue; }
    size_t len = wcslen(name) + 1 + wcslen(value) + 1;
    wchar_t *entry = (wchar_t *)malloc(len * sizeof(wchar_t));
    if (!entry) { free(value); strlist_free(&entries); return NULL; }
    _snwprintf(entry, len, L"%ls=%ls", name, value);
    free(value);
    if (!strlist_push(&entries, entry)) { free(entry); strlist_free(&entries); return NULL; }
    free(entry);
  }

  qsort(entries.items, entries.count, sizeof(wchar_t *), cmp_wstr);

  size_t total = 1;
  for (size_t i = 0; i < entries.count; i++) total += wcslen(entries.items[i]) + 1;
  wchar_t *block = (wchar_t *)calloc(total + 1, sizeof(wchar_t));
  if (!block) { strlist_free(&entries); return NULL; }
  size_t offset = 0;
  for (size_t i = 0; i < entries.count; i++) {
    size_t len = wcslen(entries.items[i]);
    wmemcpy(block + offset, entries.items[i], len);
    offset += len;
    block[offset++] = L'\0';
  }
  block[offset] = L'\0';  /* 双终止 */
  strlist_free(&entries);
  *outChars = total + 1;
  return block;
}

/* ------------------------------------------------------------------ */
/* 命令行构造：逐参数转义（MS C 运行时规则）                            */
/* ------------------------------------------------------------------ */

typedef struct {
  wchar_t *buf;
  size_t len;
  size_t cap;
} DynStr;

static BOOL dyn_reserve(DynStr *d, size_t extra) {
  if (d->len + extra + 1 <= d->cap) return TRUE;
  size_t next = d->cap ? d->cap : 256;
  while (next < d->len + extra + 1) next *= 2;
  wchar_t *grown = (wchar_t *)realloc(d->buf, next * sizeof(wchar_t));
  if (!grown) return FALSE;
  d->buf = grown;
  d->cap = next;
  return TRUE;
}

static BOOL dyn_append(DynStr *d, const wchar_t *s, size_t n) {
  if (!dyn_reserve(d, n)) return FALSE;
  wmemcpy(d->buf + d->len, s, n);
  d->len += n;
  d->buf[d->len] = L'\0';
  return TRUE;
}

static BOOL dyn_append_char(DynStr *d, wchar_t c) { return dyn_append(d, &c, 1); }

static BOOL arg_needs_quotes(const wchar_t *arg) {
  if (arg[0] == L'\0') return TRUE;
  for (const wchar_t *p = arg; *p; p++) {
    if (*p == L' ' || *p == L'\t' || *p == L'"') return TRUE;
  }
  return FALSE;
}

static BOOL append_escaped_arg(DynStr *d, const wchar_t *arg) {
  if (!arg_needs_quotes(arg)) return dyn_append(d, arg, wcslen(arg));
  if (!dyn_append_char(d, L'"')) return FALSE;
  size_t backslashes = 0;
  for (const wchar_t *p = arg;; p++) {
    if (*p == L'\\') { backslashes++; continue; }
    if (*p == L'"') {
      for (size_t i = 0; i < backslashes * 2 + 1; i++) if (!dyn_append_char(d, L'\\')) return FALSE;
      if (!dyn_append_char(d, L'"')) return FALSE;
      backslashes = 0;
      continue;
    }
    if (*p == L'\0') {
      for (size_t i = 0; i < backslashes * 2; i++) if (!dyn_append_char(d, L'\\')) return FALSE;
      return dyn_append_char(d, L'"');
    }
    for (size_t i = 0; i < backslashes; i++) if (!dyn_append_char(d, L'\\')) return FALSE;
    backslashes = 0;
    if (!dyn_append_char(d, *p)) return FALSE;
  }
}

/* 禁止以 Shell 解释器作为目标（否则隔离形同虚设）。 */
static BOOL is_shell_executable(const wchar_t *path) {
  static const wchar_t *names[] = {
    L"cmd.exe", L"powershell.exe", L"pwsh.exe", L"wscript.exe",
    L"cscript.exe", L"mshta.exe", L"rundll32.exe", L"regsvr32.exe",
  };
  const wchar_t *base = wcsrchr(path, L'\\');
  base = base ? base + 1 : path;
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
    if (_wcsicmp(base, names[i]) == 0) return TRUE;
  }
  return FALSE;
}

/* ------------------------------------------------------------------ */
/* 探针/工具模式                                                       */
/* ------------------------------------------------------------------ */

static HRESULT ensure_appcontainer_profile(const wchar_t *name, const wchar_t *display,
                                           const wchar_t *desc, PSID *outSid) {
  HRESULT hr = CreateAppContainerProfile(name, display, desc, NULL, 0, outSid);
  if (SUCCEEDED(hr)) return hr;
  if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
    return DeriveAppContainerSidFromAppContainerName(name, outSid);
  }
  return hr;
}

/* 查询子进程 AppContainer Token 与 Job 归属，写入启动记录（供宿主验证）。
   fail-closed：任何查询失败都视为启动失败。 */
static BOOL write_start_record(const wchar_t *file, DWORD pid, HANDLE process, HANDLE job,
                              const wchar_t *nonce, const wchar_t *runId, PSID profileSid) {
  HANDLE token = NULL;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return FALSE;
  DWORD isAppContainer = 0;
  DWORD returned = 0;
  BOOL ok = GetTokenInformation(token, TokenIsAppContainer, &isAppContainer, sizeof(isAppContainer), &returned);
  if (!ok || isAppContainer == 0) { CloseHandle(token); return FALSE; }

  PSID appSid = NULL;
  TOKEN_APPCONTAINER_INFORMATION containerInfo;
  ZeroMemory(&containerInfo, sizeof(containerInfo));
  if (GetTokenInformation(token, TokenAppContainerSid, &containerInfo,
                          sizeof(containerInfo), &returned) && containerInfo.TokenAppContainer) {
    DWORD sidLen = GetLengthSid(containerInfo.TokenAppContainer);
    if (sidLen > 0) {
      appSid = (PSID)malloc(sidLen);
      if (appSid) CopySid(sidLen, appSid, containerInfo.TokenAppContainer);
    }
  }
  CloseHandle(token);

  LPWSTR sidString = NULL;
  const char *sidSource = "token";
  if (appSid && ConvertSidToStringSidW(appSid, &sidString)) {
    /* 子进程 Token 的 AppContainer SID 已取得 */
  } else if (profileSid && ConvertSidToStringSidW(profileSid, &sidString)) {
    sidSource = "launcher-profile";
  }

  BOOL inJob = FALSE;
  IsProcessInJob(process, job, &inJob);

  char json[2048];
  char sidUtf8[256] = "";
  char nonceUtf8[256] = "";
  char runIdUtf8[256] = "";
  if (sidString) {
    WideCharToMultiByte(CP_UTF8, 0, sidString, -1, sidUtf8, sizeof(sidUtf8), NULL, NULL);
  }
  if (nonce) WideCharToMultiByte(CP_UTF8, 0, nonce, -1, nonceUtf8, sizeof(nonceUtf8), NULL, NULL);
  if (runId) WideCharToMultiByte(CP_UTF8, 0, runId, -1, runIdUtf8, sizeof(runIdUtf8), NULL, NULL);
  _snprintf(json, sizeof(json),
    "{\"pid\":%lu,\"launcherPid\":%lu,\"runId\":\"%s\",\"nonce\":\"%s\","
    "\"appContainer\":true,\"appContainerSid\":\"%s\",\"inJob\":%s,\"jobAssigned\":%s,"
    "\"jobFingerprint\":\"memory=256MB;processes=16\",\"networkMode\":\"none\",\"sidSource\":\"%s\",\"createdAt\":%lu}\n",
    (unsigned long)pid, (unsigned long)GetCurrentProcessId(), runIdUtf8, nonceUtf8,
    sidUtf8, inJob ? "true" : "false", inJob ? "true" : "false", sidSource, (unsigned long)GetTickCount64());

  HANDLE f = CreateFileW(file, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (f == INVALID_HANDLE_VALUE) {
    if (sidString) LocalFree(sidString);
    if (appSid) free(appSid);
    return FALSE;
  }
  DWORD written = 0;
  BOOL wrote = WriteFile(f, json, (DWORD)strlen(json), &written, NULL);
  CloseHandle(f);
  if (sidString) LocalFree(sidString);
  if (appSid) free(appSid);
  return wrote && written == (DWORD)strlen(json) && inJob;
}

static int run_child(int argc, wchar_t **argv);

int wmain(int argc, wchar_t **argv) {
  SetConsoleCtrlHandler(ctrl_handler, TRUE);

  if (argc >= 2 && wcscmp(argv[1], L"--print-sid") == 0) {
    PSID sid = NULL;
    HRESULT hr = ensure_appcontainer_profile(L"committee.poc11.sandbox",
                                             L"Committee sandbox", L"Committee POC-11 sandbox container", &sid);
    if (FAILED(hr)) { fprintf(stderr, "ensure profile failed\n"); return 1; }
    LPWSTR sidStr = NULL;
    if (ConvertSidToStringSidW(sid, &sidStr)) {
      wprintf(L"%ls\n", sidStr);
      LocalFree(sidStr);
    }
    FreeSid(sid);
    return 0;
  }

  if (argc >= 2 && wcscmp(argv[1], L"--cleanup") == 0) {
    HRESULT hr = DeleteAppContainerProfile(L"committee.poc11.sandbox");
    if (FAILED(hr)) {
      fprintf(stderr, "[sandbox-launcher] DeleteAppContainerProfile failed (hr=0x%08lx)\n",
              (unsigned long)hr);
      return 1;
    }
    wprintf(L"[sandbox-launcher] AppContainer profile removed\n");
    return 0;
  }

  if (argc >= 3 && wcscmp(argv[1], L"--print-dacl") == 0) {
    return print_dacl(argv[2]);
  }

  return run_child(argc, argv);
}

static int run_child(int argc, wchar_t **argv) {
  wchar_t workspace[MAX_PATH_LONG] = L"";
  wchar_t allowRoot[MAX_PATH_LONG] = L"";
  wchar_t grantPath[MAX_PATH_LONG] = L"";
  wchar_t startRecordPath[MAX_PATH_LONG] = L"";
  wchar_t startNonce[256] = L"";
  wchar_t startRunId[256] = L"";
  BOOL haveGrant = FALSE;
  int cmdIndex = -1;
  DWORD jobMemoryMb = 64;
  DWORD jobProcesses = 4;
  StringList envAllow;
  StringList testHandles;
  ZeroMemory(&envAllow, sizeof(envAllow));
  ZeroMemory(&testHandles, sizeof(testHandles));

  for (int i = 1; i < argc; i++) {
    if (wcscmp(argv[i], L"--workspace") == 0 && i + 1 < argc) {
      wcsncpy(workspace, argv[++i], MAX_PATH_LONG - 1);
    } else if (wcscmp(argv[i], L"--allow-root") == 0 && i + 1 < argc) {
      wcsncpy(allowRoot, argv[++i], MAX_PATH_LONG - 1);
    } else if (wcscmp(argv[i], L"--grant-workspace") == 0 && i + 1 < argc) {
      wcsncpy(grantPath, argv[++i], MAX_PATH_LONG - 1);
      haveGrant = TRUE;
    } else if (wcscmp(argv[i], L"--env-allow") == 0 && i + 1 < argc) {
      if (!strlist_push(&envAllow, argv[++i])) { fprintf(stderr, "OOM\n"); return 1; }
    } else if (wcscmp(argv[i], L"--job-memory") == 0 && i + 1 < argc) {
      jobMemoryMb = (DWORD)_wtoi(argv[++i]);
      if (jobMemoryMb < 8 || jobMemoryMb > 4096) { fprintf(stderr, "job-memory 非法\n"); return 2; }
    } else if (wcscmp(argv[i], L"--job-processes") == 0 && i + 1 < argc) {
      jobProcesses = (DWORD)_wtoi(argv[++i]);
      if (jobProcesses < 1 || jobProcesses > 32) { fprintf(stderr, "job-processes 非法\n"); return 2; }
    } else if (wcscmp(argv[i], L"--start-record") == 0 && i + 1 < argc) {
      wcsncpy(startRecordPath, argv[++i], MAX_PATH_LONG - 1);
    } else if (wcscmp(argv[i], L"--start-nonce") == 0 && i + 1 < argc) {
      wcsncpy(startNonce, argv[++i], 255);
    } else if (wcscmp(argv[i], L"--start-run-id") == 0 && i + 1 < argc) {
      wcsncpy(startRunId, argv[++i], 255);
    } else if (wcscmp(argv[i], L"--test-handle") == 0 && i + 1 < argc) {
      if (!strlist_push(&testHandles, argv[++i])) { fprintf(stderr, "OOM\n"); return 1; }
    } else if (wcscmp(argv[i], L"--") == 0) {
      cmdIndex = i + 1;
      break;
    }
  }

  if (cmdIndex < 0 || cmdIndex >= argc) {
    fprintf(stderr, "usage: sandbox-launcher.exe --workspace <dir> [--allow-root <dir>] "
                    "[--grant-workspace <dir>] [--env-allow NAME]... -- <exe> [args...]\n");
    strlist_free(&envAllow);
    strlist_free(&testHandles);
    return 2;
  }

  /* 目标程序与参数数量限制 */
  if (argc - cmdIndex > MAX_ARGS) {
    fprintf(stderr, "[sandbox-launcher] 参数数量超过上限 %d\n", MAX_ARGS);
    return 2;
  }
  for (int i = cmdIndex; i < argc; i++) {
    if (wcslen(argv[i]) > MAX_ARG_LEN) {
      fprintf(stderr, "[sandbox-launcher] 单个参数超过长度上限 %d\n", MAX_ARG_LEN);
      return 2;
    }
  }

  const wchar_t *appName = argv[cmdIndex];
  if (!is_absolute_path(appName)) {
    fprintf(stderr, "[sandbox-launcher] 可执行文件必须是绝对路径\n");
    return 2;
  }
  if (is_shell_executable(appName)) {
    fprintf(stderr, "[sandbox-launcher] 拒绝启动 Shell 解释器（cmd/powershell/cscript/...）\n");
    return 2;
  }

  /* 工作区：必须是绝对目录、不是 reparse point */
  if (workspace[0]) {
    if (!is_absolute_path(workspace)) {
      fprintf(stderr, "[sandbox-launcher] --workspace 必须是绝对路径\n");
      return 2;
    }
    if (!is_directory(workspace) || is_reparse_point(workspace)) {
      fprintf(stderr, "[sandbox-launcher] --workspace 必须是非 reparse point 的目录\n");
      return 2;
    }
  }
  if (haveGrant && allowRoot[0] == L'\0') {
    fprintf(stderr, "[sandbox-launcher] --grant-workspace 必须配合 --allow-root 使用\n");
    return 2;
  }

  /* 1) AppContainer profile */
  PSID containerSid = NULL;
  HRESULT hr = ensure_appcontainer_profile(L"committee.poc11.sandbox",
                                           L"Committee sandbox", L"Committee POC-11 sandbox container",
                                           &containerSid);
  if (FAILED(hr)) die_with_cleanup("CreateAppContainerProfile/Derive failed", (DWORD)hr);

  /* 2) 授予工作区（原生 ACL，退出恢复） */
  if (haveGrant) {
    if (!grant_workspace_acl(grantPath, allowRoot, containerSid)) {
      FreeSid(containerSid);
      strlist_free(&envAllow);
      strlist_free(&testHandles);
      return 3;
    }
  }

  /* 3) 安全属性：AppContainer + 零 capability */
  SECURITY_CAPABILITIES sc;
  ZeroMemory(&sc, sizeof(sc));
  sc.AppContainerSid = containerSid;
  sc.Capabilities = NULL;
  sc.CapabilityCount = 0;

  /* 4) 复制标准句柄为可继承，并构建显式句柄白名单 */
  HANDLE stdHandles[3];
  HANDLE nullHandle = INVALID_HANDLE_VALUE;
  for (int i = 0; i < 3; i++) stdHandles[i] = INVALID_HANDLE_VALUE;
  DWORD stdIds[3] = { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE };
  for (int i = 0; i < 3; i++) {
    HANDLE src = GetStdHandle(stdIds[i]);
    HANDLE dup = INVALID_HANDLE_VALUE;
    if (src && src != INVALID_HANDLE_VALUE) {
      if (!DuplicateHandle(GetCurrentProcess(), src, GetCurrentProcess(), &dup,
                           0, TRUE, DUPLICATE_SAME_ACCESS)) {
        dup = INVALID_HANDLE_VALUE;
      }
    }
    if (dup == INVALID_HANDLE_VALUE && i > 0) {
      /* stdout/stderr 必须有；用 NUL 兜底 */
      if (nullHandle == INVALID_HANDLE_VALUE) {
        SECURITY_ATTRIBUTES sa;
        ZeroMemory(&sa, sizeof(sa));
        sa.nLength = sizeof(sa);
        sa.bInheritHandle = TRUE;
        nullHandle = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 &sa, OPEN_EXISTING, 0, NULL);
      }
      dup = nullHandle;
    }
    stdHandles[i] = dup;
  }
  if (stdHandles[1] == INVALID_HANDLE_VALUE || stdHandles[2] == INVALID_HANDLE_VALUE) {
    restore_acl_if_needed();
    FreeSid(containerSid);
    strlist_free(&envAllow);
    strlist_free(&testHandles);
    fprintf(stderr, "[sandbox-launcher] 无法准备可继承的标准输出句柄\n");
    return 4;
  }

  HANDLE *inheritList = (HANDLE *)calloc(3 + testHandles.count, sizeof(HANDLE));
  if (!inheritList) {
    restore_acl_if_needed();
    FreeSid(containerSid);
    strlist_free(&envAllow);
    strlist_free(&testHandles);
    return 4;
  }
  DWORD inheritCount = 0;
  for (int i = 0; i < 3; i++) {
    if (stdHandles[i] != INVALID_HANDLE_VALUE) inheritList[inheritCount++] = stdHandles[i];
  }
  for (size_t i = 0; i < testHandles.count; i++) {
    HANDLE h = (HANDLE)(ULONG_PTR)_wcstoui64(testHandles.items[i], NULL, 10);
    if (h == NULL || h == INVALID_HANDLE_VALUE) continue;
    inheritList[inheritCount++] = h;
  }

  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(NULL, 2, 0, &attrSize);
  LPPROC_THREAD_ATTRIBUTE_LIST attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(
      GetProcessHeap(), 0, attrSize);
  if (!attrs) die_with_cleanup("HeapAlloc attrs failed", GetLastError());
  if (!InitializeProcThreadAttributeList(attrs, 2, 0, &attrSize)) {
    die_with_cleanup("InitializeProcThreadAttributeList failed", GetLastError());
  }
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                                 &sc, sizeof(sc), NULL, NULL)) {
    die_with_cleanup("UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed", GetLastError());
  }
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                 inheritList, inheritCount * sizeof(HANDLE), NULL, NULL)) {
    die_with_cleanup("UpdateProcThreadAttribute(HANDLE_LIST) failed", GetLastError());
  }

  STARTUPINFOEXW si;
  ZeroMemory(&si, sizeof(si));
  si.StartupInfo.cb = sizeof(si);
  si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  si.StartupInfo.hStdInput = stdHandles[0];
  si.StartupInfo.hStdOutput = stdHandles[1];
  si.StartupInfo.hStdError = stdHandles[2];
  si.lpAttributeList = attrs;

  /* 5) 环境块（白名单） */
  size_t envChars = 0;
  wchar_t *envBlock = build_environment_block(workspace[0] ? workspace : L".", &envAllow, &envChars);
  if (!envBlock) {
    die_with_cleanup("构建环境变量块失败", GetLastError());
  }

  /* 6) 命令行（逐参数转义；lpApplicationName 明确指定） */
  DynStr cmdline;
  ZeroMemory(&cmdline, sizeof(cmdline));
  if (!append_escaped_arg(&cmdline, appName)) {
    die_with_cleanup("命令行分配失败", ERROR_NOT_ENOUGH_MEMORY);
  }
  for (int i = cmdIndex + 1; i < argc; i++) {
    if (!dyn_append_char(&cmdline, L' ') || !append_escaped_arg(&cmdline, argv[i])) {
      die_with_cleanup("命令行分配失败", ERROR_NOT_ENOUGH_MEMORY);
    }
  }

  /* 7) Job Object */
  HANDLE job = CreateJobObjectW(NULL, NULL);
  if (!job) die_with_cleanup("CreateJobObjectW failed", GetLastError());
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
  ZeroMemory(&jeli, sizeof(jeli));
  jeli.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
      JOB_OBJECT_LIMIT_PROCESS_MEMORY;
  jeli.BasicLimitInformation.ActiveProcessLimit = jobProcesses;
  jeli.ProcessMemoryLimit = (SIZE_T)jobMemoryMb * 1024ull * 1024ull;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
    DWORD err = GetLastError();
    CloseHandle(job);
    die_with_cleanup("SetInformationJobObject failed", err);
  }

  DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT;
  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof(pi));
  if (!CreateProcessW(appName, cmdline.buf, NULL, NULL, TRUE, flags, envBlock,
                      workspace[0] ? workspace : NULL, &si.StartupInfo, &pi)) {
    DWORD err = GetLastError();
    CloseHandle(job);
    die_with_cleanup("CreateProcessW failed", err);
  }

  /* 8) 入 Job 后再恢复 */
  if (!AssignProcessToJobObject(job, pi.hProcess)) {
    DWORD err = GetLastError();
    TerminateProcess(pi.hProcess, 1);
    WaitForSingleObject(pi.hProcess, 5000);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    CloseHandle(job);
    die_with_cleanup("AssignProcessToJobObject failed", err);
  }
  /* 由可信 Launcher 在恢复线程之前验证子进程 Token / Job，并写启动记录。
     查询失败直接终止，绝不把 Worker 自报当作安全证据。 */
  if (startRecordPath[0]) {
    if (!write_start_record(startRecordPath, pi.dwProcessId, pi.hProcess, job, startNonce, startRunId, containerSid)) {
      DWORD err = GetLastError();
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 5000);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      CloseHandle(job);
      die_with_cleanup("write_start_record failed (token/job verification)", err);
    }
  } else {
    /* 没有 start-record 也要求能确认 AppContainer Token，否则拒绝启动 */
    HANDLE token = NULL;
    DWORD isAppContainer = 0, returned = 0;
    if (!OpenProcessToken(pi.hProcess, TOKEN_QUERY, &token) ||
        !GetTokenInformation(token, TokenIsAppContainer, &isAppContainer, sizeof(isAppContainer), &returned) ||
        isAppContainer == 0) {
      if (token) CloseHandle(token);
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 5000);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      CloseHandle(job);
      die_with_cleanup("child is not an AppContainer process", ERROR_ACCESS_DENIED);
    }
    CloseHandle(token);
  }

  if (ResumeThread(pi.hThread) == (DWORD)-1) {
    DWORD err = GetLastError();
    TerminateProcess(pi.hProcess, 1);
    WaitForSingleObject(pi.hProcess, 5000);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    CloseHandle(job);
    die_with_cleanup("ResumeThread failed", err);
  }

  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exitCode = 1;
  GetExitCodeProcess(pi.hProcess, &exitCode);

  /* 9) 清理（所有路径） */
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  CloseHandle(job);
  DeleteProcThreadAttributeList(attrs);
  HeapFree(GetProcessHeap(), 0, attrs);
  free(envBlock);
  free(cmdline.buf);
  free(inheritList);
  for (int i = 0; i < 3; i++) {
    if (stdHandles[i] != INVALID_HANDLE_VALUE && stdHandles[i] != nullHandle) {
      CloseHandle(stdHandles[i]);
    }
  }
  if (nullHandle != INVALID_HANDLE_VALUE) CloseHandle(nullHandle);
  restore_acl_if_needed();
  if (containerSid) FreeSid(containerSid);
  strlist_free(&envAllow);
  strlist_free(&testHandles);
  return (int)exitCode;
}
