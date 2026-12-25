#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>

// Node's Windows SEA loader uses a named RCDATA resource. Use the Windows
// resource API to add it to an owned, unsigned copy of the pinned runtime.
int wmain(int argc, wchar_t **argv) {
    if (argc != 3) return 2;
    FILE *input = _wfopen(argv[2], L"rb");
    if (!input) return 3;
    long size;
    if (fseek(input, 0, SEEK_END) || (size = ftell(input)) <= 0 || fseek(input, 0, SEEK_SET)) {
        fclose(input);
        return 4;
    }
    void *blob = malloc((size_t)size);
    if (!blob || fread(blob, 1, (size_t)size, input) != (size_t)size) {
        free(blob);
        fclose(input);
        return 5;
    }
    fclose(input);

    HANDLE update = BeginUpdateResourceW(argv[1], FALSE);
    if (!update) {
        fwprintf(stderr, L"BeginUpdateResourceW: %lu\n", GetLastError());
        free(blob);
        return 6;
    }
    BOOL added = UpdateResourceW(update, MAKEINTRESOURCEW(10), L"NODE_SEA_BLOB",
                                 MAKELANGID(LANG_NEUTRAL, SUBLANG_NEUTRAL), blob, (DWORD)size);
    if (!added) fwprintf(stderr, L"UpdateResourceW: %lu\n", GetLastError());
    BOOL saved = EndUpdateResourceW(update, !added);
    if (!saved) fwprintf(stderr, L"EndUpdateResourceW: %lu\n", GetLastError());
    free(blob);
    return added && saved ? 0 : 7;
}
