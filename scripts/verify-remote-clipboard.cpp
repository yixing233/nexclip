// Build from an x64 Native Tools prompt, then run the executable with --verify:
// cl /std:c++17 /EHsc /utf-8 scripts\verify-remote-clipboard.cpp /link /SUBSYSTEM:WINDOWS
// Only launches copies of this test. No clipboard data is read or written.
#include "../src-tauri/src/platform/remote_clipboard.hpp"
#include <initializer_list>
#include <cstdio>

namespace {
int runLauncher(bool automatic) {
    if (probeChild() != 0) return 20;
    wchar_t flag[2]{};
    if (GetEnvironmentVariableW(L"NEXCLIP_TEST_INHERIT", flag, 2) != 1) return 21;
    const BOOL inherit = flag[0] == L'1';
    wchar_t path[MAX_PATH];
    if (!GetEnvironmentVariableW(L"NEXCLIP_TEST_CONTROLLER", path, MAX_PATH)) return 23;
    wchar_t manual[] = L"mock --controller";
    wchar_t background[] = L"mock --controller-auto";
    auto command = automatic ? background : manual;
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
    wchar_t root[MAX_PATH];
    if (!uuServiceDirectory(LR"("D:\Program Files\Netease\GameViewer\GameViewerService.exe" --service)", root) ||
        wcscmp(root, LR"(D:\Program Files\Netease\GameViewer)")) return 50;
    if (!uuServiceDirectory(LR"(E:\Apps\UU\GameViewerService.exe --service)", root) ||
        wcscmp(root, LR"(E:\Apps\UU)")) return 51;
    for (auto invalid : {LR"(\\server\UU\GameViewerService.exe)", LR"(..\GameViewerService.exe)",
                         LR"(C:\UU\GameViewer.exe)", LR"(C:\UU\GameViewerService.exe.bak)",
                         LR"("C:\UU\GameViewerService.exe)", LR"(C:\UU\..\GameViewerService.exe)"}) {
        if (uuServiceDirectory(invalid, root)) return 52;
    }
    verifyLaunch();
    wchar_t copy[MAX_PATH];
    if (FAILED(StringCchPrintfW(copy, MAX_PATH, L"%ls.%lu.exe", self, GetCurrentProcessId())) ||
        !CopyFileW(self, copy, TRUE)) return 30;
    struct Cleanup { const wchar_t* path; ~Cleanup() { DeleteFileW(path); } } cleanup{copy};
    const ClientSpec spec{wcsrchr(copy, L'\\') + 1, {nullptr}};
    verifyLaunch(true);
    if (!SetEnvironmentVariableW(L"NEXCLIP_TEST_CONTROLLER", copy)) return 31;
    for (auto inherit : {L"0", L"1"}) {
        if (!SetEnvironmentVariableW(L"NEXCLIP_TEST_INHERIT", inherit)) return 32;
        for (auto mode : {LaunchMode::Manual, LaunchMode::UuAutoRun}) {
            Handle controller{launchIsolatedUu(self, copy, mode)};
            if (observeLaunch(controller.value, spec, copy, true, true) != Restricted) return 33;
            if (runningStatus(spec, self) != Running) return 34;
            if (WaitForSingleObject(controller.value, 7000) != WAIT_OBJECT_0) return 35;
            DWORD result = 0;
            if (!GetExitCodeProcess(controller.value, &result) || result != 0) return 36;
            if (runningStatus(spec, copy) != Ready) return 37;
        }
    }
    // If the launcher starts a different executable the unrestricted child
    // must never execute. The current process and its clipboard stay intact.
    wchar_t name[96];
    swprintf_s(name, L"Local\\NexClipUnexpectedController_%lu", GetCurrentProcessId());
    Handle unexpected{CreateEventW(nullptr, TRUE, FALSE, name)};
    if (!unexpected.value || !SetEnvironmentVariableW(L"NEXCLIP_TEST_UNEXPECTED", name)) return 55;
    try {
        Handle wrong{launchIsolatedUu(self, L"invalid.exe", LaunchMode::Manual)};
        return 38;
    } catch (const Failure& failure) {
        if (failure.error != 0) throw;
    }
    if (WaitForSingleObject(unexpected.value, 100) != WAIT_TIMEOUT) return 56;
    if (runningStatus(spec, copy) != Ready) return 39;
    if (stationAccess(GetCurrentProcess()) != ClipboardAccess::Allowed) return 40;
    // A normal launch still permits ordinary access to the clipboard.
    Handle ordinary{launch(copy, LaunchMode::UuAutoRun, Policy::Normal)};
    if (WaitForSingleObject(ordinary.value, 5000) != WAIT_OBJECT_0) return 41;
    DWORD result = 0;
    if (!GetExitCodeProcess(ordinary.value, &result) || result != 0) return 42;
    return 0;
}
} // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR args, int) {
    if (!wcscmp(args, probeArg)) return probeChild();
    if (!wcscmp(args, L"--auto-run")) {
        if (stationAccess(GetCurrentProcess()) == ClipboardAccess::Denied) return runLauncher(true);
        return stationAccess(GetCurrentProcess()) == ClipboardAccess::Allowed ? 0 : 54;
    }
    if (!wcscmp(args, L"--controller") || !wcscmp(args, L"--controller-auto")) {
        wchar_t name[96];
        if (GetEnvironmentVariableW(L"NEXCLIP_TEST_UNEXPECTED", name, ARRAYSIZE(name))) {
            Handle unexpected{OpenEventW(EVENT_MODIFY_STATE, FALSE, name)};
            if (unexpected.value) SetEvent(unexpected.value);
            return 57;
        }
        STARTUPINFOW startup{};
        GetStartupInfoW(&startup);
        const bool automatic = (startup.dwFlags & STARTF_USESHOWWINDOW) && startup.wShowWindow == SW_SHOWMINNOACTIVE;
        if (automatic != !wcscmp(args, L"--controller-auto")) return 45;
        if (probeChild() != 0) return 46;
        PROCESS_MITIGATION_CHILD_PROCESS_POLICY childPolicy{};
        if (!GetProcessMitigationPolicy(GetCurrentProcess(), ProcessChildProcessPolicy, &childPolicy, sizeof(childPolicy)) ||
            !childPolicy.NoChildProcessCreation) return 47;
        // Signal a real GUI input-idle state, then verify access again.
        SetTimer(nullptr, 0, 1600, nullptr);
        MSG message{};
        while (GetMessageW(&message, nullptr, 0, 0) > 0 && message.message != WM_TIMER) {}
        return probeChild();
    }
    wchar_t path[MAX_PATH];
    DWORD length = GetModuleFileNameW(nullptr, path, MAX_PATH);
    if (!length || length >= MAX_PATH) return 42;
    try {
        if (!*args) return runLauncher(false);
        if (!wcscmp(args, L"--verify")) return verify(path);
        return 43;
    } catch (const Failure& failure) {
        fwprintf(stderr, L"%ls (%lu)\n", failure.message, failure.error);
        return 44;
    }
}
