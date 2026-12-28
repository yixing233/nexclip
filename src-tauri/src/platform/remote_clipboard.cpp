#include "remote_clipboard.hpp"

extern "C" int nexclip_remote_probe() noexcept {
    return probeChild();
}

extern "C" int nexclip_remote_self_test() noexcept {
    try {
        verifyLaunch();
    } catch (...) { return 1; }
    return 0;
}

enum class RemoteRequest : unsigned { Status, Manual, UuAutoRun };

extern "C" int nexclip_remote_status(unsigned id, unsigned request, int restricted, wchar_t* message, size_t capacity) noexcept {
    if (id != 0 || request > static_cast<unsigned>(RemoteRequest::UuAutoRun)) return Failed;
    const auto action = static_cast<RemoteRequest>(request);
    return checkedStatus(action != RemoteRequest::Status, message, capacity,
                         restricted != 0, action == RemoteRequest::UuAutoRun);
}
