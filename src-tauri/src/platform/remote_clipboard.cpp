#include "remote_clipboard.hpp"

extern "C" int nexclip_remote_probe() noexcept {
    return probeChild();
}

extern "C" int nexclip_remote_self_test() noexcept {
    try {
        Handle job{clipboardJob()};
        verifyLaunch(job.value);
    } catch (...) { return 1; }
    return 0;
}

enum class RemoteRequest : unsigned { Status, Manual, UuAutoRun };

extern "C" int nexclip_remote_status(unsigned id, unsigned request, int restricted, wchar_t* message, size_t capacity) noexcept {
    if (id >= ClientCount || request > static_cast<unsigned>(RemoteRequest::UuAutoRun)) return Failed;
    const auto action = static_cast<RemoteRequest>(request);
    if (action == RemoteRequest::UuAutoRun && id != Uu) return Failed;
    return checkedStatus(static_cast<Client>(id), action != RemoteRequest::Status, message, capacity,
                         restricted != 0, action == RemoteRequest::UuAutoRun);
}
