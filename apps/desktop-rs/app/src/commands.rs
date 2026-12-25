//! What the window may ask for: one command per command of the bridge (`registerIpc` in
//! `apps/desktop/src/main/ipc.ts`). A call is refused unless it comes from the app's own page in
//! the `main` window (Tauri checks that, by the capability file) and its arguments pass
//! (`args.rs`); only then does the engine hear of it.

use std::rc::Rc;

use quart_core::bridge::{AppView, BridgeReply, BridgeResult, IdleResolution};
use quart_core::task::LocalFuture;
use quart_tracker::{CommandResult, Tracker};
use tauri::{Builder, Runtime, State, WebviewWindow};

use crate::args::{Id, Language, NoArgs, NoticeId, ServerAddress, WindowAction};
use crate::engine::Engine;
use crate::tracking::Tracking;

type EngineState<'a> = State<'a, Engine<Tracking>>;
/// The error is for the page's console: the person is told by the view, or by a `BridgeReply`.
type Answer<T> = Result<T, String>;

/// Runs `work` with the tracker and gives its answer. Handed over at once: see [`Engine::ask`].
async fn ask<R: Send + 'static>(
    engine: &Engine<Tracking>,
    work: impl FnOnce(&Rc<Tracker>) -> LocalFuture<R> + Send + 'static,
) -> Answer<R> {
    engine.ask(move |tracking| work(&tracking.tracker)).await.map_err(|e| e.to_string())
}

/// [`ask`], for a command that may fail.
async fn run(
    engine: &Engine<Tracking>,
    work: impl FnOnce(&Rc<Tracker>) -> LocalFuture<CommandResult> + Send + 'static,
) -> Answer<()> {
    ask(engine, work).await?.map_err(|e| e.to_string())
}

/// [`ask`], for a command whose failure the person is told.
async fn reply(
    engine: &Engine<Tracking>,
    work: impl FnOnce(&Rc<Tracker>) -> LocalFuture<BridgeResult> + Send + 'static,
) -> Answer<BridgeReply> {
    ask(engine, work).await.map(BridgeReply::from)
}

/// [`ask`], for a command that is over at once.
async fn tell<R: Send + 'static>(engine: &Engine<Tracking>, work: impl FnOnce(&Rc<Tracker>) -> R + Send + 'static) -> Answer<R> {
    ask(engine, move |tracker| Box::pin(std::future::ready(work(tracker)))).await
}

#[tauri::command]
async fn get_view(engine: EngineState<'_>, _args: NoArgs) -> Answer<AppView> {
    tell(&engine, |t| t.view()).await
}

/// Nothing is passed: the sign-in happens in the person's browser, never through the window.
#[tauri::command]
async fn sign_in(engine: EngineState<'_>, _args: NoArgs) -> Answer<BridgeReply> {
    reply(&engine, |t| t.sign_in()).await
}

#[tauri::command]
async fn cancel_sign_in(engine: EngineState<'_>, _args: NoArgs) -> Answer<()> {
    tell(&engine, |t| t.cancel_sign_in()).await
}

#[tauri::command]
async fn reopen_sign_in(engine: EngineState<'_>, _args: NoArgs) -> Answer<()> {
    tell(&engine, |t| t.reopen_sign_in()).await
}

#[tauri::command]
async fn sign_out(engine: EngineState<'_>, _args: NoArgs) -> Answer<()> {
    run(&engine, |t| t.sign_out()).await
}

#[tauri::command]
async fn start(engine: EngineState<'_>, args: (Id, Option<Id>)) -> Answer<()> {
    let (Id(project), task) = args;
    run(&engine, move |t| t.start_timer(&project, task.as_ref().map(|k| k.0.as_str()))).await
}

#[tauri::command]
async fn stop(engine: EngineState<'_>, _args: NoArgs) -> Answer<()> {
    run(&engine, |t| t.stop()).await
}

#[tauri::command]
async fn switch_to(engine: EngineState<'_>, args: (Id, Option<Id>)) -> Answer<()> {
    let (Id(project), task) = args;
    run(&engine, move |t| t.switch_to(&project, task.as_ref().map(|k| k.0.as_str()))).await
}

#[tauri::command]
async fn resolve_idle(engine: EngineState<'_>, args: (IdleResolution,)) -> Answer<()> {
    run(&engine, move |t| t.resolve_idle(args.0)).await
}

#[tauri::command]
async fn delete_screenshot(engine: EngineState<'_>, args: (Id,)) -> Answer<BridgeReply> {
    reply(&engine, move |t| t.delete_screenshot(&args.0.0)).await
}

#[tauri::command]
async fn set_locale(engine: EngineState<'_>, args: (Language,)) -> Answer<()> {
    tell(&engine, move |t| t.set_locale(args.0.0)).await
}

#[tauri::command]
async fn dismiss_notice(engine: EngineState<'_>, args: (NoticeId,)) -> Answer<()> {
    tell(&engine, move |t| t.dismiss_notice(&args.0.0)).await
}

#[tauri::command]
async fn run_notice_action(engine: EngineState<'_>, args: (NoticeId,)) -> Answer<()> {
    tell(&engine, move |t| t.run_notice_action(&args.0.0)).await
}

#[tauri::command]
async fn set_server_url(engine: EngineState<'_>, args: (Option<ServerAddress>,)) -> Answer<BridgeReply> {
    reply(&engine, move |t| t.set_server_url(args.0.as_ref().map(|a| a.0.as_str()))).await
}

#[tauri::command]
async fn shot_thumb(engine: EngineState<'_>, args: (Id,)) -> Answer<Option<String>> {
    ask(&engine, move |t| t.shot_thumb(&args.0.0)).await
}

#[tauri::command]
async fn open_web_dashboard(engine: EngineState<'_>, _args: NoArgs) -> Answer<()> {
    tell(&engine, |t| t.open_web_dashboard()).await
}

/// The window's own buttons. They work without the tracker: a window that could not start its app
/// can still be closed. What closing does (hide or quit) is decided where the window is asked.
#[tauri::command]
async fn window_control<R: Runtime>(window: WebviewWindow<R>, args: (WindowAction,)) -> Answer<()> {
    match args.0 {
        WindowAction::Minimize => window.minimize(),
        WindowAction::Close => window.close(),
    }
    .map_err(|e| e.to_string())
}

/// Answers the bridge's commands with this engine.
pub fn register<R: Runtime>(builder: Builder<R>, engine: Engine<Tracking>) -> Builder<R> {
    builder.manage(engine).invoke_handler(tauri::generate_handler![
        get_view,
        sign_in,
        cancel_sign_in,
        reopen_sign_in,
        sign_out,
        start,
        stop,
        switch_to,
        resolve_idle,
        delete_screenshot,
        set_locale,
        dismiss_notice,
        run_notice_action,
        set_server_url,
        shot_thumb,
        open_web_dashboard,
        window_control,
    ])
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use tauri::ipc::CallbackFn;
    use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
    use tauri::webview::InvokeRequest;
    use tauri::{App, WebviewUrl, WebviewWindowBuilder};

    use super::*;
    use crate::command_names::COMMANDS;

    const ID: &str = "44444444-4444-4444-8444-444444444444";
    const APP: &str = "http://tauri.localhost/";
    /// What an engine whose tracker could not start answers: the command got that far.
    const REACHED: &str = "Quart could not start";

    /// The app with its real capability file, on an engine whose tracker could not start.
    struct Bridge {
        app: App<MockRuntime>,
        _engine: Engine<Tracking>,
    }

    fn bridge() -> Bridge {
        let (engine, jobs) = Engine::channel();
        jobs.spawn(|| async { Err("no tracker in this test".into()) }, |_| {}).unwrap();
        let app = register(mock_builder(), engine.clone()).build(tauri::generate_context!(test = true)).unwrap();
        Bridge { app, _engine: engine }
    }

    impl Bridge {
        fn window(&self, label: &str) -> WebviewWindow<MockRuntime> {
            WebviewWindowBuilder::new(&self.app, label, WebviewUrl::default()).build().unwrap()
        }
    }

    fn call(window: &WebviewWindow<MockRuntime>, from: &str, command: &str, args: Value) -> Result<Value, String> {
        let request = InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: from.parse().unwrap(),
            body: json!({ "args": args }).into(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        };
        let answer = get_ipc_response(window, request);
        answer.map(|b| b.deserialize().unwrap()).map_err(|e| e.as_str().map_or_else(|| e.to_string(), str::to_owned))
    }

    /// The exact arguments of every command.
    fn good() -> Vec<(&'static str, Value)> {
        vec![
            ("get_view", json!([])),
            ("sign_in", json!([])),
            ("cancel_sign_in", json!([])),
            ("reopen_sign_in", json!([])),
            ("sign_out", json!([])),
            ("start", json!([ID, null])),
            ("start", json!([ID, ID])),
            ("stop", json!([])),
            ("switch_to", json!([ID, null])),
            ("resolve_idle", json!(["keep"])),
            ("resolve_idle", json!(["discard_continue"])),
            ("resolve_idle", json!(["discard_stop"])),
            ("delete_screenshot", json!([ID])),
            ("set_locale", json!(["fr"])),
            ("dismiss_notice", json!(["capture_failed"])),
            ("run_notice_action", json!(["mac_permissions"])),
            ("set_server_url", json!(["https://quart.example.com"])),
            ("set_server_url", json!([null])),
            ("shot_thumb", json!([ID])),
            ("open_web_dashboard", json!([])),
        ]
    }

    #[test]
    fn the_exact_arguments_of_every_command_reach_the_engine() {
        let bridge = bridge();
        let window = bridge.window("main");
        for (command, args) in good() {
            assert_eq!(call(&window, APP, command, args.clone()), Err(REACHED.into()), "{command} {args}");
        }
        // Without a tracker the window can still be minimized and closed.
        for action in ["minimize", "close"] {
            assert_eq!(call(&window, APP, "window_control", json!([action])), Ok(Value::Null), "{action}");
        }
        let mut answered: Vec<_> = good().iter().map(|(c, _)| *c).chain(["window_control"]).collect();
        answered.dedup();
        assert_eq!(answered, COMMANDS);
    }

    /// Text the refusals must not be mistaken for: only `args.rs` and serde speak here.
    fn refused_for_its_arguments(answer: &Result<Value, String>) -> bool {
        answer.as_ref().is_err_and(|e| e.contains("invalid args `args`"))
    }

    #[test]
    fn extra_missing_unknown_and_malformed_arguments_never_reach_the_engine() {
        let bridge = bridge();
        let window = bridge.window("main");
        let bad = [
            ("get_view", json!([1])),
            ("sign_out", json!([{}])),
            ("stop", json!([null])),
            ("sign_in", json!(["sara@demo.quart"])),
            ("sign_in", json!([null])),
            ("sign_in", json!(["sara@demo.quart", "pw", "extra"])),
            ("sign_in", json!(["sara@demo.quart", ""])),
            ("sign_in", json!([{ "email": "sara@demo.quart" }, "pw"])),
            ("sign_in", json!(["x".repeat(400), "pw"])),
            ("cancel_sign_in", json!([1])),
            ("reopen_sign_in", json!(["https://evil.example"])),
            ("start", json!([ID])),
            ("start", json!(["not-an-id", null])),
            ("start", json!([ID, "not-an-id"])),
            ("start", json!([ID, null, "x"])),
            ("start", json!([{ "projectId": ID, "taskId": null }])),
            ("start", json!([null, null])),
            ("switch_to", json!([ID, 42])),
            ("resolve_idle", json!(["discard"])),
            ("resolve_idle", json!(["keep", "keep"])),
            ("resolve_idle", json!([null])),
            ("delete_screenshot", json!(["../../etc"])),
            ("delete_screenshot", json!([])),
            ("set_locale", json!(["de"])),
            ("set_locale", json!(["FR"])),
            ("set_locale", json!([{ "locale": "fr" }])),
            ("dismiss_notice", json!([""])),
            ("dismiss_notice", json!(["x".repeat(65)])),
            ("run_notice_action", json!([])),
            ("set_server_url", json!([])),
            ("set_server_url", json!([42])),
            ("set_server_url", json!(["https://a.example", "x"])),
            ("set_server_url", json!([format!("https://{}", "a".repeat(2041))])),
            ("shot_thumb", json!(["../thumb"])),
            ("shot_thumb", json!([])),
            ("open_web_dashboard", json!(["https://evil.example"])),
            ("window_control", json!(["maximize"])),
            ("window_control", json!([])),
            ("window_control", json!([{ "action": "close" }])),
            // Not a list at all.
            ("stop", json!({})),
            ("stop", json!(null)),
            ("start", json!({ "0": ID, "1": null })),
        ];
        for (command, args) in bad {
            let answer = call(&window, APP, command, args.clone());
            assert!(refused_for_its_arguments(&answer), "{command} {args}: {answer:?}");
        }
        // The longest that pass, counted as JavaScript does.
        for (command, args) in
            [("dismiss_notice", json!(["😀".repeat(32)])), ("set_server_url", json!([format!("https://{}", "a".repeat(2040))]))]
        {
            assert_eq!(call(&window, APP, command, args), Err(REACHED.into()), "{command}");
        }
    }

    #[test]
    fn only_the_apps_own_page_in_the_main_window_is_answered() {
        let bridge = bridge();
        let (main, other) = (bridge.window("main"), bridge.window("other"));
        for (command, args) in good().into_iter().chain([("window_control", json!(["close"]))]) {
            for (window, from) in
                [(&other, APP), (&main, "https://evil.example/"), (&main, "http://tauri.localhost.evil.example/")]
            {
                let answer = call(window, from, command, args.clone());
                let refused = answer.as_ref().is_err_and(|e| e.contains("not allowed"));
                assert!(refused, "{command} from {from} in {}: {answer:?}", window.label());
            }
        }
    }

    #[test]
    fn nothing_else_is_allowed_but_listening_to_the_view_and_moving_the_window() {
        let bridge = bridge();
        let window = bridge.window("main");
        for command in [
            "plugin:event|emit",
            "plugin:event|emit_to",
            "plugin:window|hide",
            "plugin:window|close",
            "plugin:window|set_size",
            "plugin:webview|create_webview_window",
            "plugin:app|version",
            "plugin:path|resolve_directory",
            "plugin:tray|new",
            "plugin:menu|new",
            "plugin:updater|check",
            "plugin:updater|install",
            "quit",
        ] {
            let answer = call(&window, APP, command, json!([]));
            assert!(
                answer.as_ref().is_err_and(|e| e.contains("not allowed") || e.contains("not found")),
                "{command}: {answer:?}"
            );
        }
    }

    #[test]
    fn the_capability_file_and_the_commands_agree() {
        let file: Value = serde_json::from_str(include_str!("../capabilities/main.json")).unwrap();
        assert_eq!(file["windows"], json!(["main"]));
        assert_eq!(file.get("remote"), None);
        assert_eq!(file.get("webviews"), None);
        let mut allowed: Vec<_> =
            file["permissions"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_owned()).collect();
        let mut expected: Vec<_> = COMMANDS.iter().map(|c| format!("allow-{}", c.replace('_', "-"))).collect();
        expected.extend(
            ["core:event:allow-listen", "core:event:allow-unlisten", "core:window:allow-start-dragging"].map(str::to_owned),
        );
        allowed.sort();
        expected.sort();
        assert_eq!(allowed, expected);
    }
}
