#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <io.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

#ifndef PROC_THREAD_ATTRIBUTE_JOB_LIST
#define PROC_THREAD_ATTRIBUTE_JOB_LIST ProcThreadAttributeValue(13, FALSE, TRUE, FALSE)
#endif

typedef struct {
    HANDLE owner_pipe;
    HANDLE stopped;
} StopControl;

static DWORD WINAPI watch_owner(LPVOID context) {
    StopControl *control = context;
    char byte;
    DWORD read;
    // A cancellation byte and EOF (including owner termination) both close the job.
    ReadFile(control->owner_pipe, &byte, 1, &read, NULL);
    SetEvent(control->stopped);
    return 0;
}

static void report_error(const wchar_t *action) {
    fwprintf(stderr, L"ES_WORKER_JOB: %ls failed (Win32 %lu)\n", action, GetLastError());
}

// Encode the command for the Windows CRT, preserving backslashes and empty
// arguments. Pass lpApplicationName separately so there is no path search.
static wchar_t *worker_command(int argc, wchar_t **argv) {
    size_t capacity = 1;
    for (int i = 0; i < argc; i++) capacity += 2 * wcslen(argv[i]) + 3;
    wchar_t *command = calloc(capacity, sizeof(wchar_t));
    if (!command) return NULL;
    wchar_t *out = command;
    for (int i = 0; i < argc; i++) {
        if (i) *out++ = L' ';
        *out++ = L'"';
        const wchar_t *cursor = argv[i];
        for (;;) {
            size_t slashes = 0;
            while (*cursor == L'\\') { slashes++; cursor++; }
            if (*cursor == L'"' || !*cursor) slashes *= 2;
            while (slashes) { *out++ = L'\\'; slashes--; }
            if (!*cursor) break;
            if (*cursor == L'"') *out++ = L'\\';
            *out++ = *cursor++;
        }
        *out++ = L'"';
    }
    return command;
}

static BOOL duplicate_stdio(HANDLE handles[3]) {
    const DWORD ids[] = {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
    HANDLE self = GetCurrentProcess();
    for (int i = 0; i < 3; i++) {
        HANDLE original = GetStdHandle(ids[i]);
        if (!original || original == INVALID_HANDLE_VALUE ||
            !DuplicateHandle(self, original, self, &handles[i], 0, TRUE, DUPLICATE_SAME_ACCESS)) return FALSE;
    }
    return TRUE;
}

static BOOL drain_job(HANDLE job) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting = {0};
    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL)) return FALSE;
    if (!accounting.ActiveProcesses) return TRUE;
    if (!TerminateJobObject(job, ERROR_CANCELLED)) return FALSE;
    // The original worker may exit first. Its launcher stays live until its
    // descendants have actually been reaped, so Node close is a valid receipt.
    do {
        Sleep(1);
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL)) return FALSE;
    } while (accounting.ActiveProcesses);
    return TRUE;
}

int wmain(int argc, wchar_t **argv) {
    if (argc < 2) return 125;
    const wchar_t *stage = L"owner control pipe";
    DWORD exit_code = 125;
    HANDLE stdio[3] = {0}, job = NULL, watcher = NULL;
    StopControl control = {0};
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = NULL;
    BOOL attributes_initialized = FALSE;
    PROCESS_INFORMATION worker = {0};
    wchar_t *command = NULL;

    control.owner_pipe = (HANDLE)_get_osfhandle(3);
    if (control.owner_pipe == INVALID_HANDLE_VALUE || GetFileType(control.owner_pipe) != FILE_TYPE_PIPE) goto done;
    stage = L"stop event";
    control.stopped = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!control.stopped) goto done;

    stage = L"create kill-on-close job";
    job = CreateJobObjectW(NULL, NULL);
    if (!job) goto done;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) goto done;

    stage = L"duplicate standard handles";
    if (!duplicate_stdio(stdio)) goto done;
    stage = L"prepare process attributes";
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 2, 0, &size);
    attributes = malloc(size);
    if (!attributes || !InitializeProcThreadAttributeList(attributes, 2, 0, &size)) goto done;
    attributes_initialized = TRUE;
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), NULL, NULL) ||
        !UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, stdio, sizeof(stdio), NULL, NULL)) goto done;

    stage = L"encode worker command";
    command = worker_command(argc - 1, argv + 1);
    if (!command) goto done;
    stage = L"check owner availability";
    DWORD pending;
    BOOL peeked = PeekNamedPipe(control.owner_pipe, NULL, 0, NULL, &pending, NULL);
    if (!peeked && GetLastError() != ERROR_BROKEN_PIPE) goto done;
    if (!peeked || pending) {
        exit_code = ERROR_CANCELLED;
        stage = NULL;
        goto done;
    }

    STARTUPINFOEXW startup = {0};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdio[0];
    startup.StartupInfo.hStdOutput = stdio[1];
    startup.StartupInfo.hStdError = stdio[2];
    startup.lpAttributeList = attributes;
    stage = L"create worker inside job";
    // Job assignment is part of CreateProcess. A crash here cannot strand
    // a worker between spawning it and assigning it to the owned job.
    if (!CreateProcessW(argv[1], command, NULL, NULL, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
                        NULL, NULL, &startup.StartupInfo, &worker)) goto done;
    DWORD sent;
    // The pipe is synchronous. Publish identity before the watcher blocks in ReadFile.
    WriteFile(control.owner_pipe, &worker.dwProcessId, sizeof(worker.dwProcessId), &sent, NULL);
    stage = L"watch owner";
    watcher = CreateThread(NULL, 0, watch_owner, &control, 0, NULL);
    if (!watcher) goto done;
    stage = L"wait for worker or owner";
    HANDLE events[] = {control.stopped, worker.hProcess};
    DWORD ready = WaitForMultipleObjects(2, events, FALSE, INFINITE);
    DWORD worker_exit = ERROR_CANCELLED;
    if (ready == WAIT_OBJECT_0 + 1) {
        if (!GetExitCodeProcess(worker.hProcess, &worker_exit)) goto done;
    } else if (ready != WAIT_OBJECT_0) goto done;

    stage = L"drain job";
    if (!drain_job(job)) goto done;
    exit_code = worker_exit;
    stage = NULL;

done:
    if (stage) report_error(stage);
    if (job) CloseHandle(job);
    if (worker.hThread) CloseHandle(worker.hThread);
    if (worker.hProcess) CloseHandle(worker.hProcess);
    if (attributes_initialized) DeleteProcThreadAttributeList(attributes);
    free(attributes);
    free(command);
    for (int i = 0; i < 3; i++) if (stdio[i]) CloseHandle(stdio[i]);
    // No cleanup may close the event or use the control frame while its
    // watcher is blocked. ExitProcess closes the still-owned handles.
    ExitProcess(exit_code);
}
