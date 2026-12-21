#include "remote_clipboard.hpp"

extern "C" int nexclip_remote_probe() noexcept {
    return probeChild();
}

extern "C" int nexclip_remote_self_test() noexcept {
    try { verifyLaunch(); } catch (...) { return 1; }
    return 0;
}

extern "C" int nexclip_remote_status(unsigned id, int start, int restricted, wchar_t* message, size_t capacity) noexcept {
    if (id >= ClientCount) return Failed;
    return checkedStatus(static_cast<Client>(id), start != 0, message, capacity, restricted != 0);
}
