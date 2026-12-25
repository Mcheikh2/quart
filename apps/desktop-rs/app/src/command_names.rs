//! The bridge's commands. The build script declares them to Tauri, `commands.rs` answers them, the
//! capability file allows them and `ui/src/bridge.ts` calls them: the tests hold the four together.

pub const COMMANDS: [&str; 17] = [
    "get_view",
    "sign_in",
    "cancel_sign_in",
    "reopen_sign_in",
    "sign_out",
    "start",
    "stop",
    "switch_to",
    "resolve_idle",
    "delete_screenshot",
    "set_locale",
    "dismiss_notice",
    "run_notice_action",
    "set_server_url",
    "shot_thumb",
    "open_web_dashboard",
    "window_control",
];
