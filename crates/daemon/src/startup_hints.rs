use crate::{config::DaemonConfig, screen_capture};

const BROWSER4AGENT_URL: &str = "https://github.com/mantou132/browser4agent";

pub(crate) async fn next(config: &DaemonConfig) -> Option<String> {
    browser_hint(config, screen_capture::list_browser_tabs().await.is_some())
}

fn browser_hint(config: &DaemonConfig, browser_available: bool) -> Option<String> {
    (offers_desktop(config) && !browser_available).then(|| {
        format!(
            "Install browser4agent to let agents control this computer's browser: \
             {BROWSER4AGENT_URL}"
        )
    })
}

fn offers_desktop(config: &DaemonConfig) -> bool {
    config
        .features
        .as_ref()
        .is_none_or(|features| features.iter().any(|feature| feature == "desktop"))
}
