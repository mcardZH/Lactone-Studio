#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincrypt.h>

// The stable Node-API signatures used here are resolved from the running
// Node or Electron executable. This also supports a renamed Electron host.
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value (__cdecl *napi_callback)(napi_env, napi_callback_info);

static int (__cdecl *get_info)(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
static int (__cdecl *get_buffer)(napi_env, napi_value, void **, size_t *);
static int (__cdecl *copy_buffer)(napi_env, size_t, const void *, void **, napi_value *);
static int (__cdecl *make_function)(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
static int (__cdecl *set_property)(napi_env, napi_value, const char *, napi_value);
static int (__cdecl *throw_error)(napi_env, const char *, const char *);

static napi_value transform(napi_env env, napi_callback_info context, BOOL decrypt) {
    napi_value argument, result = NULL;
    size_t count = 1, length;
    void *input;
    if (get_info(env, context, &count, &argument, NULL, NULL) != 0 ||
        count != 1 || get_buffer(env, argument, &input, &length) != 0 || length > MAXDWORD) {
        throw_error(env, "invalid_dpapi_input", "A Buffer is required for Windows protection");
        return NULL;
    }
    DATA_BLOB source = {(DWORD)length, input}, output = {0};
    BOOL success = decrypt
        ? CryptUnprotectData(&source, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &output)
        : CryptProtectData(&source, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &output);
    if (!success) {
        throw_error(env, "secure_storage_unavailable", "Windows user protection failed");
        return NULL;
    }
    int status = copy_buffer(env, output.cbData, output.pbData, NULL, &result);
    SecureZeroMemory(output.pbData, output.cbData);
    LocalFree(output.pbData);
    if (status != 0) {
        throw_error(env, "secure_storage_unavailable", "Windows protection could not return a Buffer");
        return NULL;
    }
    return result;
}

static napi_value protect(napi_env env, napi_callback_info info) { return transform(env, info, FALSE); }
static napi_value unprotect(napi_env env, napi_callback_info info) { return transform(env, info, TRUE); }

__declspec(dllexport) napi_value __cdecl napi_register_module_v1(napi_env env, napi_value exports) {
    HMODULE executable = GetModuleHandleW(NULL);
#define GET_ENTRY(destination, name) destination = (void *)GetProcAddress(executable, name)
    GET_ENTRY(get_info, "napi_get_cb_info");
    GET_ENTRY(get_buffer, "napi_get_buffer_info");
    GET_ENTRY(copy_buffer, "napi_create_buffer_copy");
    GET_ENTRY(make_function, "napi_create_function");
    GET_ENTRY(set_property, "napi_set_named_property");
    GET_ENTRY(throw_error, "napi_throw_error");
#undef GET_ENTRY
    napi_value protect_fn, unprotect_fn;
    if (get_info && get_buffer && copy_buffer && make_function && set_property && throw_error &&
        make_function(env, "protect", 7, protect, NULL, &protect_fn) == 0 &&
        make_function(env, "unprotect", 9, unprotect, NULL, &unprotect_fn) == 0 &&
        set_property(env, exports, "protect", protect_fn) == 0 &&
        set_property(env, exports, "unprotect", unprotect_fn) == 0) return exports;
    if (throw_error) throw_error(env, "secure_storage_unavailable", "Windows Node-API protection could not initialize");
    return NULL;
}
