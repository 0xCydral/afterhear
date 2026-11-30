//! Afterhear's desktop shell: a window, a tray icon and the lifecycle of the Python engine.
//!
//! The UI (../ui) talks to the engine over HTTP; this crate only starts, watches and stops the engine,
//! and answers a few commands the UI cannot do from a browser.

mod cmd;
mod engine;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

use cmd::Command;
use engine::{Engine, Status};

/// Set once a quit has begun, so a second click or `--quit` does not start another one.
struct Quitting(AtomicBool);

#[tauri::command]
fn engine_url() -> &'static str {
    engine::ENGINE_URL
}

#[tauri::command]
fn engine_status(engine: tauri::State<Arc<Engine>>) -> Status {
    engine.status()
}

#[tauri::command]
async fn restart_engine(engine: tauri::State<'_, Arc<Engine>>) -> Result<(), String> {
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || engine.restart())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn autostart_get(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
fn autostart_set(app: AppHandle, enabled: bool) -> Result<(), String> {
    let launcher = app.autolaunch();
    let result = if enabled { launcher.enable() } else { launcher.disable() };
    result.map_err(|e| e.to_string())
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Stops the engine (recording first), then exits. Runs off the calling thread: it can take a minute.
fn quit(app: &AppHandle) {
    if app.state::<Quitting>().0.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        app.state::<Arc<Engine>>().stop();
        app.exit(0);
    });
}

fn run_command(app: &AppHandle, command: Command) {
    match command {
        Command::Show => show_window(app),
        Command::Nothing => {}
        Command::Quit => quit(app),
        Command::StartRecording | Command::StopRecording | Command::ToggleRecording => {
            let engine = Arc::clone(&app.state::<Arc<Engine>>());
            thread::spawn(move || {
                let result = match command {
                    Command::StartRecording => engine.start_recording(),
                    Command::StopRecording => engine.stop_recording(),
                    _ => engine.toggle_recording(),
                };
                if let Err(e) = result {
                    eprintln!("{e}");
                }
            });
        }
    }
}

/// Builds the tray icon and starts the watcher that keeps its icon, tooltip and menu label current.
fn setup_tray(app: &tauri::App, engine: &Arc<Engine>) -> tauri::Result<()> {
    let idle = Image::from_bytes(include_bytes!("../tray/tray-idle.png"))?;
    let recording = Image::from_bytes(include_bytes!("../tray/tray-recording.png"))?;

    let toggle = MenuItem::with_id(app, "toggle", cmd::toggle_label(false), true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open Afterhear", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Afterhear", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&toggle, &open, &quit_item])?;

    let tray = TrayIconBuilder::with_id("main")
        .icon(idle.clone())
        .tooltip(cmd::tooltip(engine::State::Starting, false, 0))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "toggle" => run_command(app, Command::ToggleRecording),
            "open" => run_command(app, Command::Show),
            "quit" => run_command(app, Command::Quit),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        })
        .build(app)?;

    let (mut last_recording, mut last_tooltip) = (false, String::new());
    engine.watch(move |state, snap| {
        let tooltip = cmd::tooltip(state, snap.recording, snap.elapsed_ms);
        if tooltip != last_tooltip {
            let _ = tray.set_tooltip(Some(&tooltip));
            last_tooltip = tooltip;
        }
        if snap.recording != last_recording {
            let _ = toggle.set_text(cmd::toggle_label(snap.recording));
            let _ = tray.set_icon(Some(if snap.recording { recording.clone() } else { idle.clone() }));
            last_recording = snap.recording;
        }
    });
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            run_command(app, cmd::parse_args(&argv));
        }))
        .plugin(tauri_plugin_autostart::Builder::new().args(["--minimized"]).build())
        .invoke_handler(tauri::generate_handler![
            engine_url,
            engine_status,
            restart_engine,
            autostart_get,
            autostart_set
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            let engine = Engine::new();
            app.manage(Arc::clone(&engine));
            app.manage(Quitting(AtomicBool::new(false)));
            engine.start();
            setup_tray(app, &engine)?;
            let argv: Vec<String> = std::env::args().collect();
            if !cmd::started_minimized(&argv) {
                show_window(app.handle());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Afterhear shell")
        .run(|_app, event| {
            // The window only hides, so this is a stray exit request; a real quit passes code 0.
            if let RunEvent::ExitRequested { api, code: None, .. } = event {
                api.prevent_exit();
            }
        });
}
