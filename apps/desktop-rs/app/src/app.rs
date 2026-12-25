//! Puts the app together and runs it.

use std::sync::Arc;

use tauri::{App, DeviceEventFilter, Manager, RunEvent, WindowEvent};

use crate::commands;
use crate::engine::{Engine, Jobs};
use crate::lifecycle::CloseBehaviour;
use crate::shell::Shell;
use crate::tracking::{self, Tracking};
use crate::{built, dev, updater, window};

/// Runs until Quart quits. A second Quart shows the first one's window and ends at once.
pub fn run() -> tauri::Result<()> {
    // One worker, so that the window's commands begin in the order it sent them. What they do runs
    // on the engine's thread: here they only wait.
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build()?;
    tauri::async_runtime::set(runtime.handle().clone());

    let (engine, jobs) = Engine::channel();
    let mut builder = tauri::Builder::default();
    // First, before anything opens or reads what the running copy uses.
    if dev::data_dir().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(shell) = app.try_state::<Arc<Shell>>() {
                shell.show_window();
            }
        }));
    }

    let mut context = tauri::generate_context!();
    // Never while developing: the page comes from the development server.
    let feed = if tauri::is_dev() { None } else { built::update_feed() };
    let updates = updater::plugin_config(feed.as_ref());
    let with_updates = updates.is_some();
    if let Some(config) = updates {
        context.config_mut().plugins.0.insert("updater".into(), config);
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    commands::register(builder, engine.clone())
        // Raw input is Quart's own business, and only while the timer runs.
        .device_event_filter(DeviceEventFilter::Always)
        .setup(move |app| {
            start(app, engine, jobs, with_updates)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            let shell = window.state::<Arc<Shell>>();
            let Some(window) = window::find(window.app_handle()) else { return };
            match event {
                WindowEvent::CloseRequested { api, .. } if shell.on_close() == CloseBehaviour::Hide => {
                    api.prevent_close();
                    window::hide(&window);
                }
                // Minimised, or back.
                WindowEvent::Resized(_) => window::page_follows(&window),
                WindowEvent::Focused(true) => shell.on_focus(),
                _ => {}
            }
        })
        .build(context)?
        .run(|app, event| {
            // Nothing to end before the setup.
            let Some(shell) = app.try_state::<Arc<Shell>>() else { return };
            match event {
                RunEvent::ExitRequested { api, .. } if shell.before_exit() => api.prevent_exit(),
                RunEvent::Exit => shell.on_exit(),
                _ => {}
            }
        });
    Ok(())
}

fn start(app: &App, engine: Engine<Tracking>, jobs: Jobs<Tracking>, with_updates: bool) -> tauri::Result<()> {
    let data_dir = match dev::data_dir() {
        Some(dir) => dir,
        None => app.path().app_data_dir()?,
    };
    let shell = Shell::new(app.handle().clone(), engine);
    app.manage(shell.clone());

    let setup = shell.setup(data_dir);
    let started = shell.clone();
    let spawned = jobs.spawn(move || tracking::start(setup), move |result| started.started(result, with_updates));
    if let Err(e) = spawned {
        shell.started(Err(e.into()), with_updates);
    }
    Ok(())
}
