// Internal implementation of the UU launcher handoff. Included in remote_clipboard.hpp.
#pragma once

// The installed launcher supplies per-launch arguments. Keep them in memory
// only for the transition to the exact same installed controller. Never accept
// a command line or an executable from IPC, a file or a running process.
struct UuCommand {
    USHORT length, capacity;
    wchar_t* data;
    wchar_t buffer[2048];
    ~UuCommand() { SecureZeroMemory(this, sizeof(*this)); }

    bool read(HANDLE child) {
        using Query = LONG (NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
        const auto query = reinterpret_cast<Query>(GetProcAddress(
            GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess"));
        constexpr ULONG processCommandLineInformation = 60;
        ULONG used = 0;
        if (!query || query(child, processCommandLineInformation, this, sizeof(*this), &used) != 0 ||
            used > sizeof(*this) || data != buffer || !length || length % sizeof(wchar_t) ||
            offsetof(UuCommand, buffer) + length + sizeof(wchar_t) > used) return false;
        return wcsnlen_s(data, ARRAYSIZE(buffer)) == length / sizeof(wchar_t);
    }
};

// DEBUG_PROCESS reports children before they execute. The startup thread
// owns only the tree it creates. Do not attach to any running UU instance.
// The controller that will actually run is created separately, without a
// debugger, with its restricted station already inherited at creation.
HANDLE startUuController(const wchar_t* entry, const wchar_t* client, LaunchMode mode,
                         Handle& pending) {
    if (!_wcsicmp(entry, client))
        throw Failure{L"未找到独立的 UU 启动器，已取消受限启动", 0};
    Handle launcher{launch(entry, mode, Policy::UuLauncher)};
    const DWORD parent = GetProcessId(launcher.value);
    if (!parent || !DebugSetProcessKillOnExit(TRUE))
        throw Failure{L"无法保护 UU 的启动交接，已取消受限启动", GetLastError()};
    const auto deadline = GetTickCount64() + 10000;
    while (GetTickCount64() < deadline) {
        DEBUG_EVENT event{};
        if (!WaitForDebugEvent(&event, 250)) {
            if (GetLastError() == ERROR_SEM_TIMEOUT) continue;
            throw Failure{L"等待 UU 启动交接失败", GetLastError()};
        }
        DWORD disposition = DBG_CONTINUE;
        switch (event.dwDebugEventCode) {
        case CREATE_PROCESS_DEBUG_EVENT: {
            auto& info = event.u.CreateProcessInfo;
            Handle file{info.hFile};
            if (event.dwProcessId == parent) break;
            // The event's hProcess belongs to the debug event loop. Retain a
            // wait-only reference to confirm cleanup after the thread exits.
            if (!DuplicateHandle(GetCurrentProcess(), info.hProcess, GetCurrentProcess(),
                                 &pending.value, SYNCHRONIZE, FALSE, 0))
                throw Failure{L"无法确认 UU 启动进程状态", GetLastError()};
            wchar_t path[MAX_PATH];
            DWORD count = ARRAYSIZE(path);
            if (!QueryFullProcessImageNameW(info.hProcess, 0, path, &count))
                throw Failure{L"无法确认 UU 主控端路径，已取消受限启动", GetLastError()};
            if (!_wcsicmp(path, client)) {
                UuCommand command{};
                if (!command.read(info.hProcess))
                    throw Failure{L"无法获取本次 UU 启动参数，已取消受限启动", 0};
                // No ContinueDebugEvent for the unrestricted child. Its
                // creator thread exits with the pending event still held.
                return launch(client, mode, Policy::UuController, command.data);
            }
            // The launcher may first request its optional crash reporter.
            // It also lacks the station, so deny that new child before it runs.
            const auto leaf = wcsrchr(path, L'\\');
            if (!leaf || _wcsicmp(leaf + 1, L"crashpad_handler.exe") ||
                !TerminateProcess(info.hProcess, ERROR_ACCESS_DENIED))
                throw Failure{L"UU 启动流程已变化，无法保证剪贴板隔离，已取消启动", 0};
            CloseHandle(pending.value);
            pending.value = nullptr;
            break;
        }
        case LOAD_DLL_DEBUG_EVENT:
            if (event.u.LoadDll.hFile) CloseHandle(event.u.LoadDll.hFile);
            break;
        case EXIT_PROCESS_DEBUG_EVENT:
            if (event.dwProcessId == parent)
                throw Failure{L"UU 启动器已退出，未转为普通启动", 0};
            break;
        case EXCEPTION_DEBUG_EVENT:
            if (event.u.Exception.ExceptionRecord.ExceptionCode != EXCEPTION_BREAKPOINT)
                disposition = DBG_EXCEPTION_NOT_HANDLED;
            break;
        }
        if (!ContinueDebugEvent(event.dwProcessId, event.dwThreadId, disposition))
            throw Failure{L"无法完成 UU 启动交接", GetLastError()};
    }
    throw Failure{L"UU 启动交接超时，已取消受限启动", WAIT_TIMEOUT};
}

HANDLE launchIsolatedUu(const wchar_t* entry, const wchar_t* client, LaunchMode mode) {
    HANDLE result = nullptr;
    Handle pending{};
    std::exception_ptr error;
    // Never reuse a Tauri pool thread as the owner of launch events.
    std::thread worker([&] {
        try { result = startUuController(entry, client, mode, pending); }
        catch (...) { error = std::current_exception(); }
    });
    worker.join();
    if (pending.value && WaitForSingleObject(pending.value, 3000) != WAIT_OBJECT_0) {
        if (result) {
            TerminateProcess(result, ERROR_ACCESS_DENIED);
            CloseHandle(result);
        }
        throw Failure{L"未确认 UU 启动交接结束，已取消本次启动", WAIT_TIMEOUT};
    }
    if (error) std::rethrow_exception(error);
    return result;
}
