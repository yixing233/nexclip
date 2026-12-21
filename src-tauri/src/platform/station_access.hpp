#pragma once
#include <windows.h>
#include <stddef.h>

namespace {
// Use a per-process snapshot, never duplicate or change another process's
// handles. ProcessHandleInformation is not available on every Windows build.
// An unreadable or inconsistent snapshot is not evidence of isolation.
enum class ClipboardAccess { Unknown, Allowed, Denied };

struct StationSnapshot {
    // PROCESS_HANDLE_SNAPSHOT_INFORMATION and PROCESS_HANDLE_TABLE_ENTRY_INFO.
    struct Entry {
        HANDLE handle;
        ULONG_PTR handles, references;
        ULONG grantedAccess, typeIndex, attributes, reserved;
    };
    struct Table { ULONG_PTR count, reserved; Entry entries[1]; };
    Table* table = nullptr;

    explicit StationSnapshot(HANDLE process) {
        using Query = LONG (NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
        static const auto query = reinterpret_cast<Query>(GetProcAddress(
            GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess"));
        if (!query) return;
        constexpr ULONG processHandleInformation = 51;
        constexpr LONG sizeMismatch = static_cast<LONG>(0xC0000004u);
        constexpr ULONG limit = 8 * 1024 * 1024;
        for (ULONG size = 64 * 1024; size <= limit; size *= 2) {
            auto buffer = static_cast<Table*>(HeapAlloc(GetProcessHeap(), 0, size));
            if (!buffer) return;
            ULONG used = 0;
            const LONG status = query(process, processHandleInformation, buffer, size, &used);
            constexpr size_t header = offsetof(Table, entries);
            if (status == 0 && used >= header && used <= size &&
                buffer->count <= (used - header) / sizeof(Entry)) {
                table = buffer;
                return;
            }
            HeapFree(GetProcessHeap(), 0, buffer);
            if (status != sizeMismatch || used > limit) return;
        }
    }
    StationSnapshot(const StationSnapshot&) = delete;
    StationSnapshot& operator=(const StationSnapshot&) = delete;
    ~StationSnapshot() { if (table) HeapFree(GetProcessHeap(), 0, table); }
};

ULONG stationTypeIndex() {
    // The object type number is assigned by Windows, not a stable constant.
    const HANDLE current = GetProcessWindowStation();
    StationSnapshot snapshot{GetCurrentProcess()};
    if (snapshot.table && current) {
        for (ULONG_PTR i = 0; i < snapshot.table->count; ++i) {
            const auto& item = snapshot.table->entries[i];
            if (item.handle == current) return item.typeIndex;
        }
    }
    return 0;
}

ClipboardAccess stationAccess(HANDLE process) {
    const ULONG type = stationTypeIndex();
    if (!type) return ClipboardAccess::Unknown;
    StationSnapshot snapshot{process};
    ClipboardAccess access = ClipboardAccess::Unknown;
    if (!snapshot.table) return access;
    for (ULONG_PTR i = 0; i < snapshot.table->count; ++i) {
        const auto& item = snapshot.table->entries[i];
        if (item.typeIndex != type) continue;
        const auto next = (item.grantedAccess & WINSTA_ACCESSCLIPBOARD)
            ? ClipboardAccess::Allowed : ClipboardAccess::Denied;
        if (access != ClipboardAccess::Unknown && access != next) return ClipboardAccess::Unknown;
        access = next;
    }
    return access;
}
} // namespace
