#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0a00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#define PATH_CAPACITY 32768
#define SLOT_CAPACITY 64
#define TRIAL_TIMEOUT_MS 60000
#define LICENSE_CAPACITY (256 * 1024)

typedef struct {
  wchar_t root[PATH_CAPACITY];
  wchar_t apps[PATH_CAPACITY];
  wchar_t slot[PATH_CAPACITY];
  wchar_t runtime[PATH_CAPACITY];
  wchar_t host[PATH_CAPACITY];
  wchar_t record[PATH_CAPACITY];
  wchar_t temporary[PATH_CAPACITY];
  wchar_t command[PATH_CAPACITY];
} Paths;

typedef struct {
  char id[33];
  char previous[SLOT_CAPACITY];
  char target[SLOT_CAPACITY];
  wchar_t verdict[PATH_CAPACITY];
} Trial;

typedef struct {
  PROCESS_INFORMATION process;
  HANDLE slot;
  HANDLE lease;
} Running;

static int combine(wchar_t *output, const wchar_t *directory, const wchar_t *leaf) {
  int count = swprintf(output, PATH_CAPACITY, L"%ls\\%ls", directory, leaf);
  return count > 0 && count < PATH_CAPACITY;
}

static void wide_ascii(wchar_t *output, const char *value) {
  while (*value) *output++ = (unsigned char)*value++;
  *output = L'\0';
}

static HANDLE open_ordinary(const wchar_t *name, int directory, DWORD access, DWORD share, DWORD disposition) {
  DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : 0);
  HANDLE file = CreateFileW(name, access, share, NULL, disposition, flags, NULL);
  BY_HANDLE_FILE_INFORMATION info;
  if (file != INVALID_HANDLE_VALUE &&
      (!GetFileInformationByHandle(file, &info) ||
       (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
       !!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != directory)) {
    CloseHandle(file);
    return INVALID_HANDLE_VALUE;
  }
  return file;
}

static int module_root(Paths *paths, wchar_t *mutex_name) {
  wchar_t *slash;
  DWORD length = GetModuleFileNameW(NULL, paths->root, PATH_CAPACITY);
  if (!length || length >= PATH_CAPACITY || !(slash = wcsrchr(paths->root, L'\\'))) return 0;
  *slash = L'\0';
  HANDLE directory = open_ordinary(paths->root, 1, FILE_READ_ATTRIBUTES,
                                  FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING);
  if (directory == INVALID_HANDLE_VALUE) return 0;
  BY_HANDLE_FILE_INFORMATION info;
  int found = GetFileInformationByHandle(directory, &info);
  CloseHandle(directory);
  if (!found) return 0;
  swprintf(mutex_name, 96, L"Local\\EsterStudio.Launch.%08lx.%08lx%08lx",
           (unsigned long)info.dwVolumeSerialNumber, (unsigned long)info.nFileIndexHigh,
           (unsigned long)info.nFileIndexLow);
  return 1;
}

static int read_record(const wchar_t *file, char *bytes, DWORD capacity) {
  HANDLE handle = open_ordinary(file, 0, GENERIC_READ,
                                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, OPEN_EXISTING);
  if (handle == INVALID_HANDLE_VALUE) return 0;
  LARGE_INTEGER size;
  DWORD received;
  int valid = GetFileSizeEx(handle, &size) && size.QuadPart > 0 && size.QuadPart < capacity &&
              ReadFile(handle, bytes, (DWORD)size.QuadPart, &received, NULL) &&
              received == (DWORD)size.QuadPart && memchr(bytes, 0, received) == NULL;
  CloseHandle(handle);
  if (!valid) return 0;
  bytes[received] = '\0';
  return 1;
}

static char *take_line(char **next) {
  char *line = *next;
  char *end = strchr(line, '\n');
  if (!end) return NULL;
  *end = '\0';
  *next = end + 1;
  if (end > line && end[-1] == '\r') end[-1] = '\0';
  return line;
}

static int digit(char value) { return value >= '0' && value <= '9'; }

static int slot_tag(const char *value) {
  if (!value || strlen(value) >= SLOT_CAPACITY || *value++ != 'v') return 0;
  for (int part = 0; part < 3; ++part) {
    if (!digit(*value) || (*value == '0' && digit(value[1]))) return 0;
    while (digit(*value)) ++value;
    if (part != 2 && *value++ != '.') return 0;
  }
  if (!*value) return 1;
  if (*value++ != '-') return 0;
  int dev = !strncmp(value, "dev", 3);
  if (dev) value += 3;
  else if (*value++ != 'r') return 0;
  if (!digit(*value) || *value == '0' || (!dev && *value == '1' && !digit(value[1])) || strlen(value) > 8) return 0;
  while (digit(*value)) ++value;
  return *value == '\0';
}

static int read_active(Paths *paths, char *slot) {
  char data[128], *next = data;
  if (!combine(paths->record, paths->root, L"active-slot.txt") ||
      !read_record(paths->record, data, sizeof(data))) return 0;
  const char *tag = take_line(&next);
  if (!slot_tag(tag) || *next) return 0;
  strcpy(slot, tag);
  return 1;
}

static int read_trial(Paths *paths, Trial *trial) {
  char data[192], *next = data;
  if (!combine(paths->record, paths->root, L"update-trial.txt") ||
      !read_record(paths->record, data, sizeof(data))) return 0;
  const char *id = take_line(&next), *previous = id ? take_line(&next) : NULL;
  const char *target = previous ? take_line(&next) : NULL;
  if (!id || strlen(id) != 32 || strspn(id, "0123456789abcdef") != 32 ||
      !slot_tag(previous) || !slot_tag(target) || *next || !strcmp(previous, target)) return 0;
  strcpy(trial->id, id);
  strcpy(trial->previous, previous);
  strcpy(trial->target, target);
  wchar_t leaf[80], wide_id[33];
  wide_ascii(wide_id, id);
  swprintf(leaf, 80, L".es-wave-%ls.verdict", wide_id);
  return combine(trial->verdict, paths->root, leaf);
}

static int append(wchar_t *command, size_t *length, wchar_t c) {
  if (*length + 1 >= PATH_CAPACITY) return 0;
  command[(*length)++] = c;
  command[*length] = L'\0';
  return 1;
}

/* Mirror CommandLineToArgvW quoting, including a trailing slash in quoted paths. */
static int quote(wchar_t *command, size_t *length, const wchar_t *arg) {
  if (*length && !append(command, length, L' ')) return 0;
  if (!append(command, length, L'"')) return 0;
  for (size_t slashes = 0;; ++arg) {
    wchar_t c = *arg;
    if (c == L'\\') { ++slashes; continue; }
    size_t escaped = slashes * ((c == L'"' || !c) ? 2 : 1);
    for (size_t i = 0; i < escaped; ++i) if (!append(command, length, L'\\')) return 0;
    if (!c) return append(command, length, L'"');
    if (c == L'"' && !append(command, length, L'\\')) return 0;
    if (!append(command, length, c)) return 0;
    slashes = 0;
  }
}

static void close_running(Running *running) {
  if (running->process.hProcess) CloseHandle(running->process.hProcess);
  if (running->slot != INVALID_HANDLE_VALUE) CloseHandle(running->slot);
  if (running->lease != INVALID_HANDLE_VALUE) CloseHandle(running->lease);
}

static int path_presence(const wchar_t *name) {
  if (GetFileAttributesW(name) != INVALID_FILE_ATTRIBUTES) return 1;
  DWORD error = GetLastError();
  return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? 0 : -1;
}

static int choose_slots_root(Paths *paths) {
  if (!combine(paths->apps, paths->root, L"app") ||
      !combine(paths->temporary, paths->root, L"apps")) return 0;
  int current = path_presence(paths->apps), legacy = path_presence(paths->temporary);
  if (current < 0 || legacy < 0 || current == legacy) return 0;
  if (legacy) wcscpy(paths->apps, paths->temporary);
  return 1;
}

static int launch(Paths *paths, const char *tag, const Trial *trial, int argc, wchar_t **argv, Running *running) {
  *running = (Running){.slot = INVALID_HANDLE_VALUE, .lease = INVALID_HANDLE_VALUE};
  wchar_t wide_slot[SLOT_CAPACITY];
  wide_ascii(wide_slot, tag);
  if (!choose_slots_root(paths) || !combine(paths->slot, paths->apps, wide_slot) ||
      !combine(paths->runtime, paths->slot, L"runtime") ||
      !combine(paths->host, paths->runtime, L"Ester-Studio-host.exe")) return 0;

  HANDLE apps = open_ordinary(paths->apps, 1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING);
  if (apps == INVALID_HANDLE_VALUE) return 0;
  HANDLE runtime = INVALID_HANDLE_VALUE, host = INVALID_HANDLE_VALUE;
  int launched = 0;
  running->slot = open_ordinary(paths->slot, 1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING);
  if (running->slot == INVALID_HANDLE_VALUE) goto done;
  runtime = open_ordinary(paths->runtime, 1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING);
  if (runtime == INVALID_HANDLE_VALUE) goto done;
  host = open_ordinary(paths->host, 0, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, OPEN_EXISTING);
  if (host == INVALID_HANDLE_VALUE) goto done;
  if (!combine(paths->record, paths->slot, L".es-slot-lease")) goto done;
  running->lease = open_ordinary(paths->record, 0, GENERIC_READ, FILE_SHARE_READ, OPEN_ALWAYS);
  if (running->lease == INVALID_HANDLE_VALUE) goto done;

  size_t length = 0;
  if (!quote(paths->command, &length, paths->host)) goto done;
  if (trial) {
    wchar_t switch_arg[80] = L"--es-wave-update=";
    wide_ascii(switch_arg + wcslen(switch_arg), trial->id);
    if (!quote(paths->command, &length, switch_arg)) goto done;
  }
  /* A trial receipt can only be requested by this launcher. */
  const wchar_t update_switch[] = L"--es-wave-update=";
  for (int i = 1; i < argc; i++) {
    if (!wcsncmp(argv[i], update_switch, ARRAYSIZE(update_switch) - 1)) continue;
    if (!quote(paths->command, &length, argv[i])) goto done;
  }
  STARTUPINFOW start = {.cb = sizeof(start)};
  SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", NULL);
  if (!CreateProcessW(paths->host, paths->command, NULL, NULL, FALSE, 0, NULL, NULL, &start, &running->process)) goto done;
  CloseHandle(running->process.hThread);
  launched = 1;
done:
  if (host != INVALID_HANDLE_VALUE) CloseHandle(host);
  if (runtime != INVALID_HANDLE_VALUE) CloseHandle(runtime);
  CloseHandle(apps);
  if (!launched) close_running(running);
  return launched;
}

static int write_slot_record(Paths *paths, const wchar_t *name, const char *tag) {
  wchar_t leaf[96];
  LARGE_INTEGER nonce;
  QueryPerformanceCounter(&nonce);
  swprintf(leaf, 96, L".es-launcher-%lu-%llx.tmp", (unsigned long)GetCurrentProcessId(),
           (unsigned long long)nonce.QuadPart);
  if (!combine(paths->record, paths->root, name) || !combine(paths->temporary, paths->root, leaf)) return 0;
  HANDLE output = CreateFileW(paths->temporary, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
  if (output == INVALID_HANDLE_VALUE) return 0;
  char contents[96];
  DWORD length = (DWORD)snprintf(contents, sizeof(contents), "%s\n", tag), written;
  int saved = WriteFile(output, contents, length, &written, NULL) && written == length && FlushFileBuffers(output);
  CloseHandle(output);
  if (saved && MoveFileExW(paths->temporary, paths->record, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return 1;
  DeleteFileW(paths->temporary);
  return 0;
}

/* The active slot is authoritative. The root projection may be one known slot
 * ahead or behind it following an interrupted transaction. */
static int read_license(const wchar_t *name, char *bytes, DWORD *length, BY_HANDLE_FILE_INFORMATION *identity, int private_file) {
  HANDLE source = open_ordinary(name, 0, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, OPEN_EXISTING);
  if (source == INVALID_HANDLE_VALUE) return 0;
  LARGE_INTEGER size;
  int ok = GetFileInformationByHandle(source, identity) && (!private_file || identity->nNumberOfLinks == 1) &&
    GetFileSizeEx(source, &size) && size.QuadPart > 0 && size.QuadPart <= LICENSE_CAPACITY &&
    ReadFile(source, bytes, (DWORD)size.QuadPart, length, NULL) && *length == (DWORD)size.QuadPart;
  CloseHandle(source);
  return ok;
}

static int slot_license(Paths *paths, const char *tag, char *bytes, DWORD *length) {
  wchar_t wide_tag[SLOT_CAPACITY];
  wide_ascii(wide_tag, tag);
  if (!choose_slots_root(paths) || !combine(paths->slot, paths->apps, wide_tag)) return 0;
  HANDLE parent = open_ordinary(paths->apps, 1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING);
  if (parent == INVALID_HANDLE_VALUE) return 0;
  HANDLE slot = open_ordinary(paths->slot, 1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING);
  BY_HANDLE_FILE_INFORMATION identity;
  int ok = slot != INVALID_HANDLE_VALUE && combine(paths->record, paths->slot, L"LICENSE.txt") &&
    read_license(paths->record, bytes, length, &identity, 0);
  if (slot != INVALID_HANDLE_VALUE) CloseHandle(slot);
  CloseHandle(parent);
  return ok;
}

static int set_license_attributes(const wchar_t *file, const BY_HANDLE_FILE_INFORMATION *expected, int readonly) {
  HANDLE handle = open_ordinary(file, 0, FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, OPEN_EXISTING);
  if (handle == INVALID_HANDLE_VALUE) return 0;
  BY_HANDLE_FILE_INFORMATION identity;
  FILE_BASIC_INFO attributes;
  int ok = GetFileInformationByHandle(handle, &identity) && identity.nNumberOfLinks == 1 &&
    (!expected || (identity.dwVolumeSerialNumber == expected->dwVolumeSerialNumber &&
      identity.nFileIndexHigh == expected->nFileIndexHigh && identity.nFileIndexLow == expected->nFileIndexLow)) &&
    GetFileInformationByHandleEx(handle, FileBasicInfo, &attributes, sizeof(attributes));
  if (ok && !!(attributes.FileAttributes & FILE_ATTRIBUTE_READONLY) != readonly) {
    attributes.FileAttributes &= readonly ? ~FILE_ATTRIBUTE_NORMAL : ~FILE_ATTRIBUTE_READONLY;
    if (readonly) attributes.FileAttributes |= FILE_ATTRIBUTE_READONLY;
    if (!attributes.FileAttributes) attributes.FileAttributes = FILE_ATTRIBUTE_NORMAL;
    ok = SetFileInformationByHandle(handle, FileBasicInfo, &attributes, sizeof(attributes));
  }
  CloseHandle(handle);
  return ok;
}

static int sync_root_license(Paths *paths, const char *active, const char *alternate) {
  char *memory = HeapAlloc(GetProcessHeap(), 0, 3 * LICENSE_CAPACITY);
  if (!memory) return 0;
  char *desired = memory, *existing = memory + LICENSE_CAPACITY, *other = memory + 2 * LICENSE_CAPACITY;
  DWORD desired_length, existing_length, other_length, written;
  BY_HANDLE_FILE_INFORMATION existing_identity, saved_identity;
  int ok = 0;
  if (!slot_license(paths, active, desired, &desired_length)) goto done;
  int have_other = alternate && slot_license(paths, alternate, other, &other_length);
  if (!combine(paths->record, paths->root, L"LICENSE.txt")) goto done;
  int present = path_presence(paths->record);
  if (present < 0) goto done;
  if (present) {
    if (!read_license(paths->record, existing, &existing_length, &existing_identity, 1)) goto done;
    if (existing_length == desired_length && !memcmp(existing, desired, desired_length)) {
      ok = set_license_attributes(paths->record, &existing_identity, 1);
      goto done;
    }
    if (!have_other || existing_length != other_length || memcmp(existing, other, other_length)) goto done;
  }
  LARGE_INTEGER nonce;
  wchar_t leaf[96];
  QueryPerformanceCounter(&nonce);
  swprintf(leaf, 96, L".es-license-%lu-%llx.tmp", (unsigned long)GetCurrentProcessId(), (unsigned long long)nonce.QuadPart);
  if (!combine(paths->temporary, paths->root, leaf)) goto done;
  HANDLE output = CreateFileW(paths->temporary, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
  if (output == INVALID_HANDLE_VALUE) goto done;
  int prepared = WriteFile(output, desired, desired_length, &written, NULL) && written == desired_length &&
    FlushFileBuffers(output) && GetFileInformationByHandle(output, &saved_identity);
  CloseHandle(output);
  if (prepared && (!present || set_license_attributes(paths->record, &existing_identity, 0)) &&
      MoveFileExW(paths->temporary, paths->record, MOVEFILE_WRITE_THROUGH | (present ? MOVEFILE_REPLACE_EXISTING : 0))) {
    ok = set_license_attributes(paths->record, &saved_identity, 1);
  } else {
    if (present) set_license_attributes(paths->record, &existing_identity, 1);
    DeleteFileW(paths->temporary);
  }
done:
  HeapFree(GetProcessHeap(), 0, memory);
  return ok;
}

static int finish_trial(Paths *paths, const Trial *trial) {
  Trial *current = HeapAlloc(GetProcessHeap(), 0, sizeof(*current));
  if (!current) return 0;
  int same = read_trial(paths, current) && !strcmp(current->id, trial->id) &&
             !strcmp(current->previous, trial->previous) && !strcmp(current->target, trial->target);
  HeapFree(GetProcessHeap(), 0, current);
  if (!same || !DeleteFileW(paths->record)) return 0;
  DeleteFileW(trial->verdict);
  return 1;
}

static int trial_healthy(const Trial *trial, HANDLE child) {
  ULONGLONG deadline = GetTickCount64() + TRIAL_TIMEOUT_MS;
  do {
    char data[16];
    if (read_record(trial->verdict, data, sizeof(data))) {
      if (!strcmp(data, "healthy") || !strcmp(data, "healthy\n") || !strcmp(data, "healthy\r\n")) return 1;
      if (!strcmp(data, "failed") || !strcmp(data, "failed\n") || !strcmp(data, "failed\r\n")) return 0;
    }
    if (WaitForSingleObject(child, 125) != WAIT_TIMEOUT) return 0;
  } while (GetTickCount64() < deadline);
  return 0;
}

static int choose_and_launch(Paths *paths, Trial *trial, int argc, wchar_t **argv, Running *running) {
  char active[SLOT_CAPACITY];
  if (!read_active(paths, active)) return 0;
  if (!read_trial(paths, trial)) return sync_root_license(paths, active, NULL) && launch(paths, active, NULL, argc, argv, running);
  if (strcmp(trial->target, active)) {
    const char *alternate = !strcmp(trial->previous, active) ? trial->target : NULL;
    return sync_root_license(paths, active, alternate) && launch(paths, active, NULL, argc, argv, running);
  }
  if (sync_root_license(paths, active, trial->previous) && launch(paths, active, trial, argc, argv, running)) {
    if (trial_healthy(trial, running->process.hProcess)) {
      if (write_slot_record(paths, L".es-wave-previous-healthy.txt", trial->previous) &&
          write_slot_record(paths, L".es-wave-last-healthy.txt", trial->target)) finish_trial(paths, trial);
      return 1;
    }
    if (WaitForSingleObject(running->process.hProcess, 0) == WAIT_TIMEOUT) {
      TerminateProcess(running->process.hProcess, 1);
      if (WaitForSingleObject(running->process.hProcess, 10000) != WAIT_OBJECT_0) {
        close_running(running);
        return 0;
      }
    }
    close_running(running);
  }
  if (!read_active(paths, active) || strcmp(trial->target, active) ||
      !sync_root_license(paths, trial->previous, trial->target)) return 0;
  if (!write_slot_record(paths, L"active-slot.txt", trial->previous)) {
    sync_root_license(paths, trial->target, trial->previous);
    return 0;
  }
  write_slot_record(paths, L".es-wave-last-rollback.txt", trial->target);
  finish_trial(paths, trial);
  return launch(paths, trial->previous, NULL, argc, argv, running);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, LPWSTR command_line, int show) {
  (void)instance; (void)previous; (void)command_line; (void)show;
  Paths *paths = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(*paths));
  Trial *trial = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(*trial));
  int argc;
  wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc), mutex_name[96];
  DWORD result = 1;
  int started = 0;
  if (paths && trial && argv && module_root(paths, mutex_name)) {
    HANDLE mutex = CreateMutexW(NULL, FALSE, mutex_name);
    if (mutex) {
      DWORD lock = WaitForSingleObject(mutex, TRIAL_TIMEOUT_MS + 15000);
      if (lock == WAIT_OBJECT_0 || lock == WAIT_ABANDONED) {
        Running running;
        started = choose_and_launch(paths, trial, argc, argv, &running);
        ReleaseMutex(mutex);
        if (started) {
          if (WaitForSingleObject(running.process.hProcess, INFINITE) == WAIT_OBJECT_0)
            GetExitCodeProcess(running.process.hProcess, &result);
          close_running(&running);
        }
      }
      CloseHandle(mutex);
    }
  }
  if (argv) LocalFree(argv);
  if (trial) HeapFree(GetProcessHeap(), 0, trial);
  if (paths) HeapFree(GetProcessHeap(), 0, paths);
  if (!started) MessageBoxW(NULL, L"无法启动 Ester Studio。请检查安装目录和程序文件。",
                            L"Ester Studio", MB_OK | MB_ICONERROR);
  return (int)result;
}
