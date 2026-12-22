// Linked into the NexClip desktop client and its native regression test.
#pragma once
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <shlobj.h>
#include <shellapi.h>
#include <ole2.h>
#include <strsafe.h>
#include <exception>
#include <thread>
#include "station_access.hpp"

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "advapi32.lib")

namespace {
constexpr wchar_t probeArg[] = L"--nexclip-remote-probe";

// Order is shared with RemoteClient in remote_clipboard.rs. Only launch a
// known controller binary, never a user-supplied command or a service.
enum Client { Uu, Sunlogin, ToDesk, ClientCount };
struct ClientSpec {
    const wchar_t* executable;
    const wchar_t* directories[2];
    const wchar_t* launcherDirectory = nullptr;
};
constexpr ClientSpec clients[ClientCount] = {
    {L"GameViewer.exe", {L"Netease\\GameViewer\\bin"}, L"Netease\\GameViewer"},
    {L"SunloginClient.exe", {L"Oray\\SunLogin\\SunloginClient", L"SunLogin\\SunloginClient"}},
    {L"ToDesk.exe", {L"ToDesk"}},
};

struct Failure { const wchar_t* message; DWORD error; };

struct Station {
    HWINSTA value = OpenWindowStationW(L"WinSta0", TRUE, WINSTA_ALL_ACCESS & ~WINSTA_ACCESSCLIPBOARD);
    ~Station() { if (value) CloseWindowStation(value); }
};

struct Handle {
    HANDLE value;
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};

// Only the restricted station should be inherited, even if the launcher was
// started with other inheritable handles (including a full-access station).
class Attributes {
public:
    LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
    explicit Attributes(DWORD count = 1) {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, count, 0, &size);
        if (!size) throw Failure{L"获取启动参数大小失败", GetLastError()};
        list = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, size));
        if (!list) throw Failure{L"分配启动参数失败", ERROR_OUTOFMEMORY};
        if (!InitializeProcThreadAttributeList(list, count, 0, &size)) {
            const auto error = GetLastError();
            HeapFree(GetProcessHeap(), 0, list);
            throw Failure{L"初始化启动参数失败", error};
        }
    }
    ~Attributes() {
        DeleteProcThreadAttributeList(list);
        HeapFree(GetProcessHeap(), 0, list);
    }
};

enum class LaunchMode { Manual, Probe, UuAutoRun };

enum class Policy { Normal, StationOnly, UuLauncher, UuController };

HANDLE createClientProcess(const wchar_t* path, LaunchMode mode, STARTUPINFOW& startup,
                           Policy policy, wchar_t* handoff = nullptr) {
    const bool restricted = policy != Policy::Normal;
    const bool controller = policy == Policy::UuController;
    const bool launcher = policy == Policy::UuLauncher;
    PROCESS_INFORMATION child{};
    const bool probe = mode == LaunchMode::Probe;
    const wchar_t* argument = probe ? probeArg : L"";
    if (mode == LaunchMode::UuAutoRun) {
        // Use UU's own login startup mode. Keep the normal tray and session indicators.
        argument = L"--auto-run";
        startup.dwFlags |= STARTF_USESHOWWINDOW;
        startup.wShowWindow = SW_SHOWMINNOACTIVE;
    }
    wchar_t command[MAX_PATH + ARRAYSIZE(probeArg) + 4];
    wchar_t directory[MAX_PATH];
    if (FAILED(StringCchPrintfW(command, ARRAYSIZE(command), L"\"%ls\"%ls%ls", path,
                               *argument ? L" " : L"", argument))) {
        throw Failure{L"程序路径过长", ERROR_FILENAME_EXCED_RANGE};
    }
    if (FAILED(StringCchCopyW(directory, ARRAYSIZE(directory), path)))
        throw Failure{L"程序路径过长", ERROR_FILENAME_EXCED_RANGE};
    auto separator = wcsrchr(directory, L'\\');
    if (!separator) throw Failure{L"程序路径无效", ERROR_BAD_PATHNAME};
    *separator = L'\0';
    const DWORD flags = (restricted ? EXTENDED_STARTUPINFO_PRESENT : 0) | (probe ? CREATE_NO_WINDOW : 0) |
                        ((controller || launcher) ? CREATE_SUSPENDED : 0) | (launcher ? DEBUG_PROCESS : 0);
    if (!CreateProcessW(path, handoff ? handoff : command, nullptr, nullptr, restricted, flags,
                        nullptr, directory, &startup, &child))
        throw Failure{probe ? L"启动自检进程失败" : L"启动远控主控端失败", GetLastError()};
    Handle thread{child.hThread};
    if (controller || launcher) {
        // Verify our own suspended child before its entry point runs. Never
        // terminate an existing controller or a process found by name.
        PROCESS_MITIGATION_CHILD_PROCESS_POLICY childPolicy{};
        if (stationAccess(child.hProcess) != ClipboardAccess::Denied ||
            (controller && (!GetProcessMitigationPolicy(child.hProcess, ProcessChildProcessPolicy, &childPolicy, sizeof(childPolicy)) ||
                            !childPolicy.NoChildProcessCreation)) ||
            ResumeThread(thread.value) != 1) {
            TerminateProcess(child.hProcess, ERROR_ACCESS_DENIED);
            CloseHandle(child.hProcess);
            throw Failure{L"无法确认 UU 剪贴板隔离，已取消受限启动", 0};
        }
    }
    return child.hProcess;
}

HANDLE launch(const wchar_t* path, LaunchMode mode, Policy isolation, wchar_t* handoff = nullptr) {
    if (isolation == Policy::Normal) {
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        return createClientProcess(path, mode, startup, isolation);
    }
    Station station;
    if (!station.value) throw Failure{L"打开受限窗口站失败", GetLastError()};
    const bool strictUu = isolation == Policy::UuController;
    Attributes attributes(strictUu ? 2 : 1);
    // A second process could reconnect to WinSta0 with full access. Do not
    // fall back to a job's read/write limits: those still allow OpenClipboard.
    DWORD policy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
    if (strictUu && !UpdateProcThreadAttribute(attributes.list, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
                                                &policy, sizeof(policy), nullptr, nullptr))
        throw Failure{L"系统不支持阻止 UU 转交启动，已取消受限启动", GetLastError()};
    if (!UpdateProcThreadAttribute(attributes.list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   &station.value, sizeof(station.value), nullptr, nullptr))
        throw Failure{L"指定要继承的窗口站失败", GetLastError()};

    // A fully qualified path such as WinSta0\Default causes Windows to reopen
    // the station with the user's usual permissions. Specify only the desktop.
    wchar_t desktop[] = L"Default";
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.lpDesktop = desktop;
    startup.lpAttributeList = attributes.list;
    return createClientProcess(path, mode, startup.StartupInfo, isolation, handoff);
}

// Exercise a GUI thread with OLE, both with and without a window handle.
// A busy clipboard alone must not count as isolation.
bool denied(HWND window) {
    SetLastError(ERROR_SUCCESS);
    if (OpenClipboard(window)) {
        CloseClipboard();
        return false;
    }
    return GetLastError() == ERROR_ACCESS_DENIED;
}

int probeChild() {
    if (FAILED(OleInitialize(nullptr))) return 10;
    HWND window = CreateWindowExW(0, L"STATIC", L"", WS_OVERLAPPEDWINDOW,
                                  0, 0, 100, 100, nullptr, nullptr, nullptr, nullptr);
    int result = 0;
    if (!window) result = 11;
    else if (!denied(window)) result = 12;
    else if (!denied(nullptr)) result = 13;
    else if (GetClipboardSequenceNumber() != 0) result = 14;
    else if (stationAccess(GetCurrentProcess()) != ClipboardAccess::Denied) result = 15;
    if (window) DestroyWindow(window);
    OleUninitialize();
    return result;
}

void verifyLaunch(bool strictUu = false) {
    wchar_t self[MAX_PATH];
    DWORD size = GetModuleFileNameW(nullptr, self, MAX_PATH);
    if (!size || size >= MAX_PATH) throw Failure{L"获取自检程序路径失败", GetLastError()};
    Handle probe{launch(self, LaunchMode::Probe, strictUu ? Policy::UuController : Policy::StationOnly)};
    DWORD result = 0;
    const DWORD wait = WaitForSingleObject(probe.value, 5000);
    if (wait == WAIT_TIMEOUT) throw Failure{L"剪贴板权限自检超时，已取消启动", WAIT_TIMEOUT};
    if (wait != WAIT_OBJECT_0 || !GetExitCodeProcess(probe.value, &result))
        throw Failure{L"剪贴板权限自检未完成", GetLastError()};
    if (result) throw Failure{L"剪贴板权限自检失败，已取消启动", result};
}

// Values are shared with remote_clipboard.rs. Running means we can detect the
// client but cannot establish its clipboard rights from the current snapshot.
enum Status { Ready, Missing, Running, Starting, Restricted, Failed, Unrestricted };

Status runningStatus(const ClientSpec& spec, const wchar_t* expectedPath) {
    DWORD session = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &session))
        throw Failure{L"查询当前会话失败", GetLastError()};
    Handle processes{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
    if (processes.value == INVALID_HANDLE_VALUE) throw Failure{L"查询远控进程失败", GetLastError()};
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (!Process32FirstW(processes.value, &entry)) throw Failure{L"读取进程列表失败", GetLastError()};
    bool found = false;
    Status result = Ready;
    do {
        DWORD otherSession = 0;
        // Sunlogin's session-0 service can have the same name as its GUI.
        if (_wcsicmp(entry.szExeFile, spec.executable) ||
            !ProcessIdToSessionId(entry.th32ProcessID, &otherSession) || otherSession != session)
            continue;
        // Even an inaccessible instance blocks duplicate launches. Only query
        // station rights for a live controller at the expected installed path.
        found = true;
        Handle process{OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE, FALSE, entry.th32ProcessID)};
        if (!process.value) return Running;
        wchar_t path[MAX_PATH];
        DWORD length = ARRAYSIZE(path);
        if (!QueryFullProcessImageNameW(process.value, 0, path, &length)) return Running;
        if (_wcsicmp(path, expectedPath)) continue; // e.g. UU's same-named launcher
        const auto access = stationAccess(process.value);
        if (WaitForSingleObject(process.value, 0) != WAIT_TIMEOUT || access == ClipboardAccess::Unknown)
            return Running;
        const Status current = access == ClipboardAccess::Denied ? Restricted : Unrestricted;
        if (result != Ready && result != current) return Running;
        result = current;
    } while (Process32NextW(processes.value, &entry));
    if (GetLastError() != ERROR_NO_MORE_FILES) throw Failure{L"读取进程列表失败", GetLastError()};
    return found && result == Ready ? Running : result;
}

bool findInRoot(const ClientSpec& spec, const wchar_t* root, wchar_t (&client)[MAX_PATH]) {
    for (const auto directory : spec.directories) {
        if (!directory) continue;
        if (FAILED(StringCchPrintfW(client, ARRAYSIZE(client), L"%ls\\%ls%ls%ls",
                                    root, directory, *directory ? L"\\" : L"", spec.executable)))
            throw Failure{L"远控软件安装路径过长", ERROR_FILENAME_EXCED_RANGE};
        const DWORD attributes = GetFileAttributesW(client);
        if (attributes != INVALID_FILE_ATTRIBUTES) {
            if (!(attributes & FILE_ATTRIBUTE_DIRECTORY)) return true;
        } else {
            const auto error = GetLastError();
            if (error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND)
                throw Failure{L"读取远控软件安装目录失败", error};
        }
    }
    return false;
}

// Only use the machine-installed service to locate UU. Do not execute its
// command line or trust per-user uninstall commands as launch targets.
bool uuServiceDirectory(const wchar_t* command, wchar_t (&root)[MAX_PATH]) {
    if (!*command || (*command == L'"' && !wcschr(command + 1, L'"'))) return false;
    int count = 0;
    auto args = CommandLineToArgvW(command, &count);
    if (!args) return false;
    const bool copied = count && SUCCEEDED(StringCchCopyW(root, MAX_PATH, args[0]));
    LocalFree(args);
    if (!copied || !iswalpha(root[0]) || root[1] != L':' || root[2] != L'\\' ||
        wcschr(root + 2, L':')) return false;
    wchar_t canonical[MAX_PATH];
    const auto length = GetFullPathNameW(root, MAX_PATH, canonical, nullptr);
    if (!length || length >= MAX_PATH || _wcsicmp(canonical, root)) return false;
    auto slash = wcsrchr(root, L'\\');
    if (!slash || _wcsicmp(slash + 1, L"GameViewerService.exe")) return false;
    *slash = 0;
    return true;
}

bool findRegisteredUu(wchar_t (&client)[MAX_PATH], wchar_t* entry) {
    wchar_t command[MAX_PATH + 128], root[MAX_PATH];
    DWORD size = sizeof(command);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, LR"(SYSTEM\CurrentControlSet\Services\GameViewerService)",
                     L"ImagePath", RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND, nullptr, command, &size)
            != ERROR_SUCCESS || !uuServiceDirectory(command, root)) return false;
    if (!findInRoot({clients[Uu].executable, {L"bin"}}, root, client)) return false;
    if (entry) {
        wchar_t launcher[MAX_PATH];
        const bool useLauncher = findInRoot({clients[Uu].executable, {L""}}, root, launcher);
        StringCchCopyW(entry, MAX_PATH, useLauncher ? launcher : client);
    }
    return true;
}

bool findClient(Client id, wchar_t (&client)[MAX_PATH], wchar_t* entry = nullptr) {
    if (id == Uu && findRegisteredUu(client, entry)) return true;
    const auto& spec = clients[id];
    constexpr int folders[] = {CSIDL_PROGRAM_FILES, CSIDL_PROGRAM_FILESX86};
    for (const int folder : folders) {
        wchar_t root[MAX_PATH];
        if (FAILED(SHGetFolderPathW(nullptr, folder, nullptr, SHGFP_TYPE_CURRENT, root)) ||
            !findInRoot(spec, root, client)) continue;
        if (entry) {
            // Starting UU's bin executable directly causes another relaunch.
            // Use its official launcher from the same installation when present.
            wchar_t launcher[MAX_PATH];
            const bool useLauncher = spec.launcherDirectory &&
                findInRoot({spec.executable, {spec.launcherDirectory}}, root, launcher);
            StringCchCopyW(entry, MAX_PATH, useLauncher ? launcher : client);
        }
        return true;
    }
    return false;
}

#include "uu_handoff.hpp"

struct LockGuard {
    SRWLOCK* lock;
    ~LockGuard() { if (lock) ReleaseSRWLockExclusive(lock); }
};

// Wait for the GUI to initialize or an early relaunch to finish. Neither the
// original process's survival nor a matching PID proves a permission grant.
Status observeLaunch(HANDLE initial, const ClientSpec& spec, const wchar_t* path, bool restricted,
                     bool strictUu = false) {
    if (strictUu) {
        // Only this handle belongs to our new controller. The startup worker
        // has already exited and the original, untrusted handoff never ran.
        WaitForInputIdle(initial, 5000);
        for (int sample = 0; sample < 3; ++sample) {
            if (WaitForSingleObject(initial, 250) != WAIT_TIMEOUT)
                throw Failure{L"UU 主程序已退出，未转为普通启动", 0};
            if (stationAccess(initial) != ClipboardAccess::Denied) {
                TerminateProcess(initial, ERROR_ACCESS_DENIED);
                throw Failure{L"无法验证 UU 主控端权限，已停止本次启动", 0};
            }
        }
        return runningStatus(spec, path);
    }
    const DWORD wait = WaitForSingleObject(initial, restricted ? 5000 : 1000);
    if (wait == WAIT_FAILED) throw Failure{L"检查主控端运行状态失败", GetLastError()};
    const auto deadline = GetTickCount64() + 4000;
    for (;;) {
        const auto status = runningStatus(spec, path);
        if (status == Restricted || status == Unrestricted) return status;
        if (GetTickCount64() >= deadline) {
            if (status != Ready) return Running;
            DWORD exitCode = 0;
            GetExitCodeProcess(initial, &exitCode);
            throw Failure{L"未检测到运行中的主控端，请刷新状态或检查客户端安装。", exitCode};
        }
        Sleep(200);
    }
}

Status clientStatus(Client id, bool start, bool restricted, bool autoRun) {
    struct ClientLocks {
        SRWLOCK launch = SRWLOCK_INIT;
        SRWLOCK state = SRWLOCK_INIT;
    };
    static ClientLocks locks[ClientCount];
    auto& [launchLock, stateLock] = locks[id];
    const auto& spec = clients[id];
    // Coalesce simultaneous launches from startup and settings. A read-only
    // query must never swallow a real launch request.
    if (start && !TryAcquireSRWLockExclusive(&launchLock)) return Starting;
    LockGuard request{start ? &launchLock : nullptr};
    AcquireSRWLockExclusive(&stateLock);
    LockGuard state{&stateLock};
    wchar_t client[MAX_PATH], entry[MAX_PATH];
    if (!findClient(id, client, start ? entry : nullptr)) return Missing;
    const Status current = runningStatus(spec, client);
    if (!start || current != Ready) return current;
    const bool strictUu = restricted && id == Uu;
    if (restricted) {
        verifyLaunch(strictUu);
        // The client may have started automatically while the probe was running.
        const Status rechecked = runningStatus(spec, client);
        if (rechecked != Ready) return rechecked;
    }
    const auto mode = autoRun && id == Uu ? LaunchMode::UuAutoRun : LaunchMode::Manual;
    Handle initial{strictUu ? launchIsolatedUu(entry, client, mode)
                            : launch(entry, mode, restricted ? Policy::StationOnly : Policy::Normal)};
    return observeLaunch(initial.value, spec, client, restricted, strictUu);
}

int checkedStatus(Client id, bool start, wchar_t* message, size_t capacity, bool restricted = true,
                  bool autoRun = false) noexcept {
    try {
        return clientStatus(id, start, restricted, autoRun);
    } catch (const Failure& failure) {
        if (failure.error)
            StringCchPrintfW(message, capacity, L"%ls（错误码 %lu）", failure.message, failure.error);
        else
            StringCchCopyW(message, capacity, failure.message);
    } catch (...) {
        StringCchCopyW(message, capacity, L"检查远控主控端时发生错误");
    }
    return Failed;
}
} // namespace
