use crate::{config::DaemonConfig, screen_capture};

pub(crate) async fn next(config: &DaemonConfig) -> Option<String> {
    browser_hint(config, screen_capture::list_browser_tabs().await.is_some())
}

fn browser_hint(config: &DaemonConfig, browser_available: bool) -> Option<String> {
    (offers_desktop(config) && !browser_available).then(|| {
        "Run `agentdeckd browser` to let agents control this computer's browser.".to_owned()
    })
}

fn offers_desktop(config: &DaemonConfig) -> bool {
    config
        .features
        .as_ref()
        .is_none_or(|features| features.iter().any(|feature| feature == "desktop"))
}
