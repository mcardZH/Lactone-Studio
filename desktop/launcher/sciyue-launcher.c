#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <wchar.h>
#include <wctype.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>

/* Only Windows system DLLs are needed. Electron owns windows and workers. */
static void fail(const wchar_t *message) {
  MessageBoxW(NULL, message, L"Ester Studio", MB_OK | MB_ICONERROR);
}
static int append(wchar_t *buffer, size_t capacity, size_t *length, wchar_t value) {
  if (*length + 1 >= capacity) return 0;
  buffer[(*length)++] = value; buffer[*length] = 0; return 1;
}
/* Windows argv quoting: double backslashes before quotes and closing quote. */
static int quote(wchar_t *buffer, size_t capacity, size_t *length, const wchar_t *value) {
  size_t slashes = 0, i;
  if (!append(buffer, capacity, length, L'"')) return 0;
  for (;;) {
    wchar_t c = *value++;
    if (c == L'\\') { slashes++; continue; }
    for (i = 0; i < slashes * ((c == L'"' || c == 0) ? 2 : 1); i++) if (!append(buffer, capacity, length, L'\\')) return 0;
    slashes = 0;
    if (c == 0) return append(buffer, capacity, length, L'"');
    if (c == L'"' && !append(buffer, capacity, length, L'\\')) return 0;
    if (!append(buffer, capacity, length, c)) return 0;
  }
}

#define CLEAN_PATH 32768
typedef struct Guard { HANDLE handle; struct Guard *next; } Guard;
static int joined(wchar_t *out,const wchar_t *root,const wchar_t *name) { size_t a=wcslen(root),b=wcslen(name);if(a+b+2>=CLEAN_PATH)return 0;wcscpy(out,root);out[a]=L'\\';wcscpy(out+a+1,name);return 1; }
static HANDLE checked_dir(const wchar_t *name,BY_HANDLE_FILE_INFORMATION *info) {
  wchar_t *actual=HeapAlloc(GetProcessHeap(),0,CLEAN_PATH*sizeof(wchar_t));HANDLE h;
  if(!actual)return INVALID_HANDLE_VALUE;actual[0]=0;
  h=CreateFileW(name,FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,NULL,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,NULL);
  if(h!=INVALID_HANDLE_VALUE){DWORD n=GetFinalPathNameByHandleW(h,actual,CLEAN_PATH,FILE_NAME_NORMALIZED|VOLUME_NAME_DOS);const wchar_t *resolved=wcsncmp(actual,L"\\\\?\\",4)==0?actual+4:actual;
    if(!GetFileInformationByHandle(h,info)||!(info->dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)||(info->dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT)||!n||n>=CLEAN_PATH||_wcsicmp(name,resolved)!=0){CloseHandle(h);h=INVALID_HANDLE_VALUE;}}
  HeapFree(GetProcessHeap(),0,actual);return h;
}
static void free_guards(Guard *g){while(g){Guard *next=g->next;CloseHandle(g->handle);HeapFree(GetProcessHeap(),0,g);g=next;}}
static int hold_chain(const wchar_t *name,Guard **guards){
  size_t n=wcslen(name),i;wchar_t *prefix;BY_HANDLE_FILE_INFORMATION info;
  if(n<3||name[1]!=L':'||name[2]!=L'\\')return 0;
  prefix=HeapAlloc(GetProcessHeap(),0,(n+1)*sizeof(wchar_t));if(!prefix)return 0;wcscpy(prefix,name);
  for(i=3;i<=n;i++)if(i==3||i==n||prefix[i]==L'\\'){
    wchar_t saved=prefix[i];HANDLE h;Guard *g;prefix[i]=0;h=checked_dir(prefix,&info);prefix[i]=saved;
    if(h==INVALID_HANDLE_VALUE){HeapFree(GetProcessHeap(),0,prefix);return 0;}g=HeapAlloc(GetProcessHeap(),0,sizeof(*g));if(!g){CloseHandle(h);HeapFree(GetProcessHeap(),0,prefix);return 0;}g->handle=h;g->next=*guards;*guards=g;
  }
  HeapFree(GetProcessHeap(),0,prefix);return 1;
}
static HANDLE checked_file(const wchar_t *name,DWORD access,DWORD share,BY_HANDLE_FILE_INFORMATION *info){
  HANDLE h=CreateFileW(name,access,share,NULL,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,NULL);
  if(h!=INVALID_HANDLE_VALUE&&(!GetFileInformationByHandle(h,info)||(info->dwFileAttributes&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT))||info->nNumberOfLinks!=1)){CloseHandle(h);h=INVALID_HANDLE_VALUE;}return h;
}
static int small_read(const wchar_t *name,char *bytes,DWORD capacity,DWORD *length,BY_HANDLE_FILE_INFORMATION *info){HANDLE h=checked_file(name,GENERIC_READ,0,info);DWORD size,got;if(h==INVALID_HANDLE_VALUE)return 0;size=info->nFileSizeLow;if(info->nFileSizeHigh||size>=capacity||!ReadFile(h,bytes,size,&got,NULL)||got!=size){CloseHandle(h);return 0;}CloseHandle(h);bytes[size]=0;*length=size;return memchr(bytes,0,size)==NULL;}
typedef struct UpdateGatePaths {
  wchar_t runtime[CLEAN_PATH], state[CLEAN_PATH], guard[CLEAN_PATH], marker[CLEAN_PATH];
  wchar_t txn[CLEAN_PATH], runner[CLEAN_PATH], executable[CLEAN_PATH], script[CLEAN_PATH], command[CLEAN_PATH];
} UpdateGatePaths;
static int prepare_update_gate(const wchar_t *root, int argc, wchar_t **argv, HANDLE *lease) {
  UpdateGatePaths *paths = HeapAlloc(GetProcessHeap(), 0, sizeof(*paths));
  wchar_t token[33], trial[64], txnName[64];
  char raw[36], phase[10];
  unsigned i;
  DWORD count, error;
  size_t length = 0;
  Guard *directories = NULL;
  BY_HANDLE_FILE_INFORMATION info;
  STARTUPINFOW start = {0};
  PROCESS_INFORMATION helper = {0};
  int result = 0;
  *lease = INVALID_HANDLE_VALUE;
  if (!paths) return 0;
  if (!joined(paths->runtime, root, L"runtime") || !hold_chain(paths->runtime, &directories)
      || !joined(paths->state, paths->runtime, L"state")) goto done;
  if (!CreateDirectoryW(paths->state, NULL) && GetLastError() != ERROR_ALREADY_EXISTS) goto done;
  if (!hold_chain(paths->state, &directories) || !joined(paths->guard, paths->state, L".es-update.guard")
      || !joined(paths->marker, paths->state, L".es-update.pending")) goto done;
  *lease = CreateFileW(paths->guard, GENERIC_READ, FILE_SHARE_READ|FILE_SHARE_WRITE, NULL,
                       OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (*lease == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(*lease, &info)
      || (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT))
      || info.nNumberOfLinks != 1) goto done;
  if (GetFileAttributesW(paths->marker) == INVALID_FILE_ATTRIBUTES) {
    error = GetLastError();
    if (error == ERROR_FILE_NOT_FOUND) result = 1;
    goto done;
  }
  if (!small_read(paths->marker, raw, sizeof(raw), &count, &info) || count != 32) goto done;
  for (i = 0; i < count; i++) {
    if (!((raw[i] >= '0' && raw[i] <= '9') || (raw[i] >= 'a' && raw[i] <= 'f'))) goto done;
    token[i] = (wchar_t)raw[i];
  }
  token[count] = 0;
  swprintf(trial, 64, L"--es-update=%ls", token);
  swprintf(txnName, 64, L".es-update-%ls", token);
  wcscpy(paths->txn, root);
  { wchar_t *tail = wcsrchr(paths->txn, L'\\');
    if (tail == NULL || (size_t)(tail - paths->txn) + wcslen(txnName) + 2 >= CLEAN_PATH) goto done;
    wcscpy(tail + 1, txnName);
  }
  if (!hold_chain(paths->txn, &directories)) goto done;
  if (argc > 1 && !wcscmp(argv[1], trial)) {
    if (joined(paths->marker, paths->txn, L"phase") && small_read(paths->marker, phase, sizeof(phase), &count, &info)
        && count == 5 && !memcmp(phase, "trial", 5)) result = 1;
    goto done;
  }
  if (!joined(paths->runner, paths->txn, L"runner") || !hold_chain(paths->runner, &directories)
      || !joined(paths->executable, paths->runner, L"python.exe") || !joined(paths->script, paths->runner, L"update_switch.py")) goto done;
  for (i = 0; i < 2; ++i) {
    HANDLE file = checked_file(i == 0 ? paths->executable : paths->script, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, &info);
    if (file == INVALID_HANDLE_VALUE) goto done;
    CloseHandle(file);
  }
  if (!quote(paths->command, CLEAN_PATH, &length, paths->executable)
      || !append(paths->command, CLEAN_PATH, &length, L' ') || !quote(paths->command, CLEAN_PATH, &length, L"-I")
      || !append(paths->command, CLEAN_PATH, &length, L' ') || !quote(paths->command, CLEAN_PATH, &length, L"-B")
      || !append(paths->command, CLEAN_PATH, &length, L' ') || !quote(paths->command, CLEAN_PATH, &length, L"-X")
      || !append(paths->command, CLEAN_PATH, &length, L' ') || !quote(paths->command, CLEAN_PATH, &length, L"utf8")
      || !append(paths->command, CLEAN_PATH, &length, L' ') || !quote(paths->command, CLEAN_PATH, &length, paths->script)
      || !append(paths->command, CLEAN_PATH, &length, L' ') || !quote(paths->command, CLEAN_PATH, &length, L"recover")) goto done;
  for (i = 1; i < (unsigned)argc; ++i) {
    if (!append(paths->command, CLEAN_PATH, &length, L' ') || !quote(paths->command, CLEAN_PATH, &length, argv[i])) goto done;
  }
  CloseHandle(*lease);
  *lease = INVALID_HANDLE_VALUE;
  start.cb = sizeof(start);
  start.dwFlags = STARTF_USESHOWWINDOW;
  start.wShowWindow = SW_HIDE;
  if (CreateProcessW(paths->executable, paths->command, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &start, &helper)) {
    CloseHandle(helper.hThread);
    CloseHandle(helper.hProcess);
    result = 2;
  }
done:
  if (result != 1 && *lease != INVALID_HANDLE_VALUE) {
    CloseHandle(*lease);
    *lease = INVALID_HANDLE_VALUE;
  }
  free_guards(directories);
  HeapFree(GetProcessHeap(), 0, paths);
  return result;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, LPWSTR commandLine, int show) {
  wchar_t module[32768], host[32768], command[32768], *slash;
  DWORD count, code = 1; int argc, i, update; size_t length = 0;
  wchar_t **argv; STARTUPINFOW start = {0}; PROCESS_INFORMATION child = {0};
  HANDLE updateLease = INVALID_HANDLE_VALUE;
  (void)instance; (void)previous; (void)commandLine; (void)show;
  count = GetModuleFileNameW(NULL, module, 32768);
  if (!count || count >= 32768 || !(slash = wcsrchr(module, L'\\'))) { fail(L"无法确定 Ester Studio 便携程序位置。"); return 1; }
  *slash = 0;
  argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv) { fail(L"无法读取 Ester Studio 启动参数。"); return 1; }
  update = prepare_update_gate(module, argc, argv, &updateLease);
  if (update != 1) {
    LocalFree(argv);
    if (!update) fail(L"Ester Studio 更新未结束或程序目录不可用。请保留目录，稍后重试。");
    return update == 2 ? 0 : 1;
  }
  if (wcslen(module) + wcslen(L"\\runtime\\Ester-Studio-host.exe") >= 32768) { fail(L"Ester Studio 程序路径过长。"); return 1; }
  wcscpy(host, module); wcscat(host, L"\\runtime");
  { DWORD attributes = GetFileAttributesW(host); if (attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) { fail(L"Ester Studio 需要同目录下完整且独立的 runtime 文件夹。"); return 1; } }
  {
    const wchar_t *names[] = {L"Ester-Studio-host.exe", L"SY-Studio-host.exe", L"sciyue-host.exe"};
    size_t runtimeLength = wcslen(host);
    for (i = 0; i < 3; i++) {
      host[runtimeLength] = 0; wcscat(host, L"\\"); wcscat(host, names[i]);
      if (GetFileAttributesW(host) != INVALID_FILE_ATTRIBUTES) break;
    }
  }
  { DWORD attributes = GetFileAttributesW(host); if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) { fail(L"缺少 Ester Studio 内部程序。请保留 Ester-Studio.exe 与完整 runtime 目录。"); return 1; } }
  if (!quote(command, 32768, &length, host)) { LocalFree(argv); return 1; }
  for (i = 1; i < argc; i++) if (!append(command, 32768, &length, L' ') || !quote(command, 32768, &length, argv[i])) { LocalFree(argv); fail(L"Ester Studio 启动参数过长。"); return 1; }
  LocalFree(argv); start.cb = sizeof(start);
  /* Preserve caller CWD and environment; host resolves resources from execPath. */

  if (!CreateProcessW(host, command, NULL, NULL, FALSE, 0, NULL, NULL, &start, &child)) {
    CloseHandle(updateLease);
    fail(L"Ester Studio 内部程序无法启动，请检查完整程序目录及访问权限。");
    return 1;
  }
  CloseHandle(child.hThread);
  if (WaitForSingleObject(child.hProcess, INFINITE) == WAIT_OBJECT_0) GetExitCodeProcess(child.hProcess, &code);
  CloseHandle(child.hProcess);
  CloseHandle(updateLease);
  return (int)code;
}
