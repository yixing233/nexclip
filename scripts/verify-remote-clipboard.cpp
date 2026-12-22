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
    Handle job{clipboardJob()};
    verifyLaunch(job.value);
    // Only this test executable is launched. Verify the command line and the
    // non-activating startup hint for both UU clipboard policies.
    for (const bool restricted : {false, true}) {
        Handle automatic{launch(copy, LaunchMode::UuAutoRun, restricted, restricted ? job.value : nullptr)};
        DWORD code = 0;
        if (WaitForSingleObject(automatic.value, 5000) != WAIT_OBJECT_0 ||
            !GetExitCodeProcess(automatic.value, &code) || code != 0) return 53;
    }
    for (auto mode : {L"0", L"1", L"2"}) {
        if (!SetEnvironmentVariableW(L"NEXCLIP_TEST_INHERIT", mode)) return 31;
        const HANDLE activeJob = *mode == L'0' ? nullptr : job.value;
        Handle launcher{launch(copy, LaunchMode::Manual, true, activeJob)};
        const auto expected = *mode == L'1' ? Restricted : activeJob ? Limited : Unrestricted;
        if (observeLaunch(launcher.value, spec, copy, true, activeJob) != expected) return 32;
        if (runningStatus(spec, self) != Running) return 33; // basename alone cannot confirm rights
        Sleep(300);
        if (runningStatus(spec, copy, job.value) != expected) return 34;
        if (expected == Limited && runningStatus(spec, copy) != Unrestricted) return 36;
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
    if (!wcscmp(args, L"--auto-run")) {
        STARTUPINFOW startup{};
        GetStartupInfoW(&startup);
        return (startup.dwFlags & STARTF_USESHOWWINDOW) && startup.wShowWindow == SW_SHOWMINNOACTIVE ? 0 : 54;
    }
    if (!wcscmp(args, L"--controller")) {
        wchar_t flag[2]{};
        if (GetEnvironmentVariableW(L"NEXCLIP_TEST_INHERIT", flag, 2) != 1) return 40;
        const int probe = probeChild();
        // A busy desktop can deny both open calls even to a normal controller.
        // Code 14 means the sequence is still readable despite that denial.
        if (flag[0] == L'1' ? probe != 0 : (probe != 12 && probe != 13 && probe != 14)) return 41;
        if (flag[0] != L'0') {
            JOBOBJECT_BASIC_UI_RESTRICTIONS limits{};
            constexpr DWORD required = JOB_OBJECT_UILIMIT_READCLIPBOARD | JOB_OBJECT_UILIMIT_WRITECLIPBOARD;
            if (!QueryInformationJobObject(nullptr, JobObjectBasicUIRestrictions, &limits, sizeof(limits), nullptr)
                || (limits.UIRestrictionsClass & required) != required) return 45;
        }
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
