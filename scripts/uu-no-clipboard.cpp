// Optional standalone build in an x64 Native Tools prompt:
// cl /nologo /std:c++17 /W4 /O2 /EHsc /MT /utf-8 scripts\uu-no-clipboard.cpp /Fe:release-out\UU-NoClipboard.exe /link /SUBSYSTEM:WINDOWS
#include "../src-tauri/src/platform/remote_clipboard.hpp"

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR args, int) {
    if (!wcscmp(args, probeArg) || !wcscmp(args, L"--probe-child")) return probeChild();
    const bool test = !wcscmp(args, L"--self-test");
    const bool check = !wcscmp(args, L"--check");
    if (*args && !test && !check) return ERROR_INVALID_PARAMETER;
    if (test) {
        try {
            Handle job{clipboardJob()};
            verifyLaunch(job.value);
        } catch (...) { return 1; }
        return 0;
    }
    wchar_t message[256]{};
    const int status = checkedStatus(Uu, !check, message, 256);
    if (check) return status;
    if (status == Restricted) return 0;
    if (status == Unrestricted) wcscpy_s(message, L"UU 主控端仍有剪贴板访问权限，隔离未生效。");
    if (status == Running) wcscpy_s(message, L"UU 正在运行，暂时读不到主控端的剪贴板权限。");
    if (status == Limited) wcscpy_s(message, L"仅限制剪贴板读写，UU 主控端仍可能占用剪贴板。");
    if (status == Missing) wcscpy_s(message, L"未找到 UU 远程主控端，请检查安装目录。");
    MessageBoxW(nullptr, message, L"UU 远程 · 禁用本机剪贴板", MB_ICONINFORMATION);
    return status;
}
