// Build from an x64 Native Tools prompt, then run the executable with --verify:
// cl /std:c++17 /EHsc /utf-8 scripts\verify-remote-clipboard.cpp /link /SUBSYSTEM:WINDOWS
// Only launches copies of this test. No clipboard data is read or written.
#include "../src-tauri/src/platform/remote_clipboard.hpp"
#include <initializer_list>

namespace {
int runLauncher(const wchar_t* path) {
    if (probeChild() != 0) return 20;
    wchar_t flag[2]{};
    if (GetEnvironmentVariableW(L"NEXCLIP_TEST_INHERIT", flag, 2) != 1) return 21;
    const BOOL inherit = flag[0] == L'1';
    wchar_t command[] = L"mock --controller";
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION child{};
    if (!CreateProcessW(path, command, nullptr, nullptr, inherit, 0,
                        nullptr, nullptr, &startup, &child)) return 22;
    CloseHandle(child.hProcess);
    CloseHandle(child.hThread);
    return 0;
}

int verify(const wchar_t* self) {
    verifyLaunch();
    wchar_t copy[MAX_PATH];
    if (FAILED(StringCchPrintfW(copy, MAX_PATH, L"%ls.%lu.exe", self, GetCurrentProcessId())) ||
        !CopyFileW(self, copy, TRUE)) return 30;
    struct Cleanup { const wchar_t* path; ~Cleanup() { DeleteFileW(path); } } cleanup{copy};
    const ClientSpec spec{wcsrchr(copy, L'\\') + 1, {nullptr}};
    for (bool inherit : {false, true}) {
        if (!SetEnvironmentVariableW(L"NEXCLIP_TEST_INHERIT", inherit ? L"1" : L"0")) return 31;
        Handle launcher{launch(copy, false)};
        const auto expected = inherit ? Restricted : Unrestricted;
        if (observeLaunch(launcher.value, spec, copy, true) != expected) return 32;
        if (runningStatus(spec, self) != Running) return 33; // basename alone cannot confirm rights
        Sleep(300);
        if (runningStatus(spec, copy) != expected) return 34;
        const auto deadline = GetTickCount64() + 4000;
        while (runningStatus(spec, copy) != Ready) {
            if (GetTickCount64() >= deadline) return 35;
            Sleep(100);
        }
    }
    return 0;
}
} // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR args, int) {
    if (!wcscmp(args, probeArg)) return probeChild();
    if (!wcscmp(args, L"--controller")) {
        wchar_t flag[2]{};
        if (GetEnvironmentVariableW(L"NEXCLIP_TEST_INHERIT", flag, 2) != 1) return 40;
        // Only stay alive for the parent's second observation if the real
        // OpenClipboard result agrees with the expected permission.
        if (probeChild() != (flag[0] == L'1' ? 0 : 12)) return 41;
        Sleep(1600);
        return 0;
    }
    wchar_t path[MAX_PATH];
    DWORD length = GetModuleFileNameW(nullptr, path, MAX_PATH);
    if (!length || length >= MAX_PATH) return 42;
    try {
        if (!*args) return runLauncher(path);
        if (!wcscmp(args, L"--verify")) return verify(path);
        return 43;
    } catch (const Failure&) { return 44; }
}
