use std::sync::Mutex;
use std::time::{Duration, Instant};

pub(crate) const ORIGINAL: &str = "https://nexclip.157342.xyz";
pub(super) const DIRECT: &str = "https://sync.157342.xyz";
const BACKOFF: Duration = Duration::from_secs(60);
static FAILED_AT: Mutex<Option<Instant>> = Mutex::new(None);

pub(crate) fn canonical(origin: &str) -> &str {
    let url = origin.trim_end_matches('/');
    if url.eq_ignore_ascii_case(DIRECT) || url.eq_ignore_ascii_case(ORIGINAL) {
        ORIGINAL
    } else {
        url
    }
}

pub(super) fn prefer_direct(origin: &str) -> bool {
    origin.trim_end_matches('/').eq_ignore_ascii_case(ORIGINAL)
        && FAILED_AT
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_none_or(|at| at.elapsed() >= BACKOFF)
}

pub(super) fn unavailable() {
    *FAILED_AT.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
}

// Keep the configured URL as the pairing and history identity. Only change the
// transport for the hosted service, never credentials, custom ports or prefixes.
pub(super) fn direct_url(url: &reqwest::Url) -> Option<reqwest::Url> {
    if url.host_str() != Some("nexclip.157342.xyz")
        || url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !prefer_direct(ORIGINAL)
    {
        return None;
    }
    let path = url.path().strip_prefix("/api/")?.split('/').next()?;
    if !matches!(
        path,
        "clipboard" | "images" | "devices" | "health" | "pairing-codes" | "pair" | "files" | "file-offers"
    ) {
        return None;
    }
    let mut direct = url.clone();
    direct.set_host(Some("sync.157342.xyz")).ok()?;
    Some(direct)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_hosted_sync_traffic_is_routed() {
        assert_eq!(canonical(DIRECT), ORIGINAL);
        assert_eq!(canonical("https://sync.157342.xyz/custom"), "https://sync.157342.xyz/custom");
        let url = reqwest::Url::parse("https://nexclip.157342.xyz/api/clipboard/history?limit=100")
            .unwrap();
        assert_eq!(
            direct_url(&url).unwrap().as_str(),
            "https://sync.157342.xyz/api/clipboard/history?limit=100"
        );
        for other in [
            "https://self.host/api/clipboard",
            "http://nexclip.157342.xyz/api/clipboard",
            "https://nexclip.157342.xyz:5033/api/clipboard",
            "https://nexclip.157342.xyz/custom/api/clipboard",
            "https://nexclip.157342.xyz/releases/test",
            "https://nexclip.157342.xyz.example.net/api/images/test",
        ] {
            assert!(direct_url(&reqwest::Url::parse(other).unwrap()).is_none());
        }
    }
}
