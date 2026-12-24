//! The Code setup's data: strate-core's ingest engine, run into edge-deck's
//! own store, and the snapshot the webview reads from it.
//!
//! The engine thread owns the store writer and calls `on_change` (already
//! throttled to [`DEBOUNCE`](strate_core::engine::DEBOUNCE)) after each
//! commit; the host turns that into one [`CHANGED_EVENT`], and the webview
//! answers it with the `code_snapshot` command ([`Reader`]).

mod backup;
mod boot;
mod snapshot;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use strate_core::cloud;
use strate_core::discovery::resolve_config_dir;
use strate_core::engine::{Config, Engine};
use strate_core::registry::{PollOptions, cli_runner};

pub use backup::{MODEL_VERSION, SCHEMA_VERSION};
pub use boot::{Boot, Halt};
pub use snapshot::{
    Agent, Cloud, CloudEdge, CloudIsland, CloudNode, CloudStatus, Edge, Focus, Header, Island,
    Reader, RosterStatus, Snapshot, Wait, WaitSource, snapshot, wait_order,
};

/// How often the engine polls `claude agents --json --all`. Left at the
/// engine's default (1 s) until latency is measured on the Edge.
pub const POLL_EVERY: Duration = Duration::from_secs(1);

/// How far back from its start the engine reads history: a session with no
/// transcript modified since is read only if the registry lists it as not
/// finished, a kept session's `/clear` chain needs it, or it is written to
/// later. Any two days are past local midnight in every time zone, so today's
/// spend is whole; the rest of the week keeps a session together with a
/// recent one that launched it or that it resumes (strate-core's
/// `Config::history_since` says what can differ across the bound).
pub const HISTORY: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// The event emitted, with no payload, each time the store changed.
pub const CHANGED_EVENT: &str = "code-changed";

/// The issue whose roster comment (`<!-- strate-roster -->`) lists the
/// cloud company's sessions, as strate-core's `owner/repo#N`.
pub const CLOUD_ROSTER: &str = "Crawford-Young/docs#5";

/// edge-deck's own store file; never strate's.
const STORE_FILE: &str = "edge-deck-agents.db";

/// Where edge-deck's store lives: a file of its own under `app_data`.
pub fn store_path(app_data: &Path) -> PathBuf {
    app_data.join(STORE_FILE)
}

/// The Claude Code config dir, resolved as strate resolves it: a non-empty
/// `CLAUDE_CONFIG_DIR`, else `~/.claude`; `None` with neither.
pub fn config_root(claude_config_dir: Option<OsString>, home: Option<PathBuf>) -> Option<PathBuf> {
    resolve_config_dir(claude_config_dir, home)
}

/// The engine config: the config dir at `root`, the store at
/// [`store_path`], the registry on when a `claude` binary is given, polled
/// every [`POLL_EVERY`], and the cloud lane reading [`CLOUD_ROSTER`]
/// through `gh` (the GitHub panel's own `gh`, so edge-deck holds no token)
/// every [`cloud::EVERY`], and history read from [`HISTORY`] before now, a
/// bound fixed for the engine's life. GitHub issues and hooks stay off;
/// debounce and tail keep the engine defaults.
pub fn engine_config(
    root: PathBuf,
    app_data: &Path,
    claude: Option<PathBuf>,
    gh: cloud::Runner,
) -> Config {
    let source = CLOUD_ROSTER
        .parse()
        .expect("CLOUD_ROSTER is an owner/repo#N source");
    Config {
        registry: claude.map(cli_runner),
        cloud: Some(cloud::Options::new(source, gh)),
        history_since: Some(SystemTime::now() - HISTORY),
        poll: PollOptions {
            every: POLL_EVERY,
            ..PollOptions::default()
        },
        ..Config::new(root, store_path(app_data))
    }
}

/// Starts the engine; a store that cannot open or a source that cannot
/// start is an error message, never a panic. A store this build is about to
/// migrate is backed up first ([`backup`]), and left alone when it cannot be
/// or when another copy of the app is running.
pub fn start(
    config: Config,
    mut on_change: impl FnMut() + Send + 'static,
) -> Result<Engine, String> {
    let failed = |e: String| format!("the Code engine did not start: {e}");
    let db = config.db.clone();
    let backup::Before { lock, finished } = backup::before_start(&db).map_err(failed)?;
    let on_change = move || {
        // Held here because the engine drops this closure when it stops (or
        // does not start), and only then.
        let _held = &lock;
        on_change();
    };
    let engine = Engine::start(config, on_change).map_err(|e| failed(e.to_string()))?;
    if finished {
        backup::after_start(&db);
    }
    Ok(engine)
}
