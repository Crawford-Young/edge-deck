pub mod agents;
mod clock;
mod cursor;
mod focus;
mod github;
mod instance;
mod obs;
mod open;
mod placement;
mod twitch;

use std::path::PathBuf;

use clock::now_ms;
use github::{Gh, GithubState, Refresher};
use obs::{Command, ObsState, Timing, Watcher};
use placement::{MonitorInfo, Placement, WindowOp, choose_placement, is_primary, window_ops};
use strate_core::engine::Engine;
use strate_core::registry::resolve_claude;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};

fn geometry(m: &tauri::Monitor) -> placement::Geometry {
    let (p, s) = (m.position(), m.size());
    ((p.x, p.y), (s.width, s.height))
}

fn describe(monitor: &tauri::Monitor, primary: Option<&tauri::Monitor>) -> MonitorInfo {
    MonitorInfo {
        width: monitor.size().width,
        height: monitor.size().height,
        x: monitor.position().x,
        y: monitor.position().y,
        scale_factor: monitor.scale_factor(),
        is_primary: is_primary(primary.map(geometry), geometry(monitor)),
    }
}

/// Place the main window and show it; returns the placement chosen.
fn place_main_window(app: &tauri::App) -> tauri::Result<Placement> {
    let window = app
        .get_webview_window("main")
        .expect("main window is declared in tauri.conf.json");
    let primary = window.primary_monitor()?;
    let monitors: Vec<MonitorInfo> = window
        .available_monitors()?
        .iter()
        .map(|m| describe(m, primary.as_ref()))
        .collect();
    let placement = choose_placement(&monitors);
    for op in window_ops(&placement) {
        match op {
            WindowOp::Decorations(on) => window.set_decorations(on)?,
            WindowOp::Position(x, y) => window.set_position(PhysicalPosition::new(x, y))?,
            WindowOp::Size(w, h) => window.set_size(PhysicalSize::new(w, h))?,
            WindowOp::Fullscreen(on) => window.set_fullscreen(on)?,
        }
    }
    window.show()?;
    Ok(placement)
}

/// On the Edge, start putting the cursor back after each touch there. A
/// listener that cannot start is logged and leaves the cursor where Windows
/// puts it.
fn start_cursor_restore(app: &tauri::App, placement: &Placement) {
    let Some(edge) = cursor::edge_rect(placement) else {
        return;
    };
    match cursor::Restorer::start(edge) {
        Ok(restorer) => {
            app.manage(restorer);
        }
        Err(e) => eprintln!("cursor restore off: {e}"),
    }
}

/// Bring the running window forward for a second start, leaving its place and
/// size alone. There is no window yet while the first is still building it.
fn raise_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // `set_focus` passes over a minimized window; on any other,
        // `unminimize` does nothing.
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// What [`instance_lock`] found: an error when it cannot be told whether another
/// copy runs, and the Code store must then stay closed.
struct OnlyCopy(Result<(), String>);

/// The check for a second start the single-instance plugin let through. A plugin
/// too, so it runs before the window and its webview are made.
fn instance_lock() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("instance-lock")
        .setup(|app, _api| {
            app.manage(OnlyCopy(claim_instance(app)));
            Ok(())
        })
        .build()
}

/// Takes the instance lock and keeps it. Ends the process when another copy
/// holds it.
fn claim_instance(app: &tauri::AppHandle) -> Result<(), String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    match instance::claim(&data) {
        instance::Claim::Sole(lock) => {
            // Held until the process ends.
            app.manage(lock);
            Ok(())
        }
        instance::Claim::Taken => {
            app.cleanup_before_exit();
            std::process::exit(0);
        }
        instance::Claim::Unknown(why) => Err(why),
    }
}

/// Current OBS state, for a webview that mounts after the last `obs-state` event.
#[tauri::command]
fn obs_state(watcher: tauri::State<'_, Watcher>) -> ObsState {
    watcher.current()
}

/// Switch OBS's program scene. An error when OBS is not connected.
#[tauri::command]
fn obs_set_scene(watcher: tauri::State<'_, Watcher>, scene: String) -> Result<(), String> {
    watcher.send(Command::SetScene(scene))
}

/// Mute or unmute an OBS input by name. An error when OBS is not connected.
#[tauri::command]
fn obs_set_mute(
    watcher: tauri::State<'_, Watcher>,
    input: String,
    muted: bool,
) -> Result<(), String> {
    watcher.send(Command::SetMute { input, muted })
}

/// Start (`true`) or stop the stream. An error when OBS is not connected.
#[tauri::command]
fn obs_stream(watcher: tauri::State<'_, Watcher>, active: bool) -> Result<(), String> {
    watcher.send(Command::Stream(active))
}

/// Start (`true`) or stop recording. An error when OBS is not connected.
#[tauri::command]
fn obs_record(watcher: tauri::State<'_, Watcher>, active: bool) -> Result<(), String> {
    watcher.send(Command::Record(active))
}

/// Clear the "stream dropped" alarm, whether or not OBS is connected. Off the
/// main thread: it waits for any `obs-state` event already on its way out.
#[tauri::command(async)]
fn obs_dismiss_drop(watcher: tauri::State<'_, Watcher>) {
    watcher.dismiss_drop();
}

/// Bring a session's terminal tab or window to the front, or open a terminal
/// attached to a background session. COM/UIA work runs on a blocking thread.
#[tauri::command]
async fn focus_terminal(
    pid: u32,
    session_id: String,
    title: String,
    kind: focus::SessionKind,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        focus::focus_terminal(pid, &session_id, &title, kind)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Open a cloud session's claude.ai page in the default browser; any other
/// URL is refused. The shell call runs on a blocking thread.
#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open::open_url(&url))
        .await
        .map_err(|e| e.to_string())?
}

/// Current GitHub state, for a webview that mounts after the last `github-state` event.
#[tauri::command]
fn github_state(refresher: tauri::State<'_, Refresher>) -> GithubState {
    refresher.current()
}

/// Start the GitHub refresher: `gh` now, then every `REFRESH_INTERVAL`.
fn start_github_refresher(app: &tauri::App) {
    let handle = app.handle().clone();
    let gh = Gh::new(github::run_gh);
    let refresher = Refresher::spawn(
        move || gh.fetch(),
        move |state| {
            let _ = handle.emit("github-state", state);
        },
        github::REFRESH_INTERVAL,
    );
    app.manage(refresher);
}

/// The Code setup's graph, needs-you and header, read from edge-deck's own
/// store on a blocking thread. `None` while the engine is still starting;
/// an error when it did not start or the store cannot be read.
#[tauri::command]
async fn code_snapshot(
    code: tauri::State<'_, agents::Boot<Engine>>,
) -> Result<Option<agents::Snapshot>, String> {
    let Some(reader) = code.reader()? else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || reader.read(now_ms()).map(Some))
        .await
        .map_err(|e| e.to_string())?
}

/// Start strate-core's engine on the real Claude config dir into edge-deck's
/// own store; each store change emits `code-changed`. Blocks while the store
/// opens, so it runs on the engine's start thread.
fn start_code_engine(app: &tauri::AppHandle) -> Result<(PathBuf, Engine), String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let home = app.path().home_dir().ok();
    let root = agents::config_root(std::env::var_os("CLAUDE_CONFIG_DIR"), home.clone())
        .ok_or("no home dir to find ~/.claude in, and CLAUDE_CONFIG_DIR is unset")?;
    let claude = resolve_claude(None, std::env::var_os("PATH"), home);
    let config = agents::engine_config(root, &data, claude, github::roster_runner(github::run_gh));
    let db = config.db.clone();
    let handle = app.clone();
    let engine = agents::start(config, move || {
        let _ = handle.emit(agents::CHANGED_EVENT, ());
    })?;
    Ok((db, engine))
}

/// Manage the Code engine and start it off the setup thread, so the window
/// is placed while its store opens. `code-changed` once it is up (or failed)
/// makes the webview read again. It opens no store when `sole`, the
/// [`OnlyCopy`] finding, is an error.
fn manage_code_engine(app: &tauri::App, sole: Result<(), String>) {
    let boot = agents::Boot::<Engine>::new();
    let handle = app.handle().clone();
    let settled = app.handle().clone();
    boot.start(
        move || {
            sole.map_err(|why| format!("the Code engine did not start: {why}"))?;
            start_code_engine(&handle)
        },
        move || {
            let _ = settled.emit(agents::CHANGED_EVENT, ());
        },
    );
    app.manage(boot);
}

/// Start the OBS watcher; it re-reads OBS's own config file on every attempt.
fn start_obs_watcher(app: &tauri::App) {
    let handle = app.handle().clone();
    let watcher = Watcher::spawn(
        || {
            obs::default_config_path()
                .map_or(Err(obs::Connection::Off), |path| obs::read_config(&path))
        },
        move |state| {
            let _ = handle.emit("obs-state", state);
        },
        Timing::default(),
    );
    app.manage(watcher);
}

/// Current Twitch state, for a webview that mounts after the last `twitch-state` event.
#[tauri::command]
fn twitch_state(twitch: tauri::State<'_, twitch::Twitch>) -> twitch::TwitchState {
    twitch.current()
}

/// Start Twitch sign-in; the device code arrives in `twitch-state`.
#[tauri::command]
fn twitch_sign_in(twitch: tauri::State<'_, twitch::Twitch>) {
    twitch.sign_in();
}

/// Forget the Twitch tokens and feeds.
#[tauri::command]
fn twitch_sign_out(twitch: tauri::State<'_, twitch::Twitch>) {
    twitch.sign_out();
}

/// Start the Twitch worker; with no client ID compiled in it stays `not-configured`.
fn start_twitch(app: &tauri::App) {
    let handle = app.handle().clone();
    let mark = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join(twitch::SIGN_OUT_MARK))
        .map_err(|e| e.to_string());
    app.manage(twitch::start(now_ms, mark, move |state| {
        let _ = handle.emit("twitch-state", state);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // These two stay first: a second start ends in one of them, before any
        // window, `setup`, a worker or the Code store.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            raise_main_window(app)
        }))
        .plugin(instance_lock())
        .invoke_handler(tauri::generate_handler![
            obs_state,
            obs_set_scene,
            obs_set_mute,
            obs_stream,
            obs_record,
            obs_dismiss_drop,
            github_state,
            focus_terminal,
            open_url,
            code_snapshot,
            twitch_state,
            twitch_sign_in,
            twitch_sign_out
        ])
        .setup(|app| {
            let sole = app.state::<OnlyCopy>().0.clone();
            start_obs_watcher(app);
            start_github_refresher(app);
            start_twitch(app);
            manage_code_engine(app, sole);
            let placement = place_main_window(app)?;
            start_cursor_restore(app, &placement);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building edge-deck")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // First: it may still have tokens to save or delete, and a Windows shutdown
                // can kill the app while a later stop waits out a `gh` run.
                if let Some(twitch) = app.try_state::<twitch::Twitch>() {
                    twitch.stop();
                }
                if let Some(watcher) = app.try_state::<Watcher>() {
                    watcher.stop();
                }
                if let Some(refresher) = app.try_state::<Refresher>() {
                    refresher.stop();
                }
                if let Some(restorer) = app.try_state::<cursor::Restorer>() {
                    restorer.stop();
                }
                if let Some(code) = app.try_state::<agents::Boot<Engine>>() {
                    code.stop();
                }
            }
        });
}
