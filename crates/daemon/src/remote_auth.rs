//! Generic remote authorization primitives shared across ACP agent login and
//! future in-session authorization flows (plugins, MCP servers, external CLIs).

pub mod browser;
pub mod handoff;
pub mod runner;

pub use browser::{BrowserInterceptor, maybe_run_browser_interceptor};
pub use handoff::{
    AuthHandoff, extract_auth_url, extract_device_code, is_localhost_url_host, route_auth_url,
    url_needs_host_localhost,
};
pub use runner::{
    AuthNotifier, AuthProgressNotifier, AuthResume, AuthTarget, AuthWatchers, CommandRunOutcome,
    REMOTE_AUTH_TIMEOUT, RemoteAuthManager, run_auth_process,
};
