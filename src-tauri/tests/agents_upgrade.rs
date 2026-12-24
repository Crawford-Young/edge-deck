//! What an app update does to the agents store already on a PC: a store the last
//! strate-core pin wrote is opened by this one, which migrates it, and every row
//! must still be there.
//!
//! `fixtures/agents-v27.sql` is that older store (its header says how it was
//! made). The tests go through `agents::start`, the way the app opens it.

use std::collections::BTreeMap;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use edge_deck_lib::agents;
use rusqlite::Connection;
use strate_core::cloud;
use strate_core::engine::Status;

const OLD_STORE: &str = include_str!("fixtures/agents-v27.sql");
const OLD_VERSION: i64 = 27;

// What an update changes by design. All else, every row of every table, must come
// through as it was. The one new table, `cloud_launches` (0029), has no row in
// the old store to lose.

/// The `meta` rows whose value moves, and why.
const META_BY_DESIGN: [(&str, &str); 2] = [
    (
        "model",
        "the version of the agent model, rebuilt once to fill cloud_launches (0029)",
    ),
    (
        "tz",
        "this machine's time zone where the fixture's is UTC: not the migrations' doing",
    ),
];

/// The column left out of a table, and why. The fixture's events are at 11:00
/// UTC, so `audit_cells.day` holds from UTC-11 to UTC+12.
const COLUMN_BY_DESIGN: (&str, &str, &str) = (
    "audit_cells",
    "id",
    "0028 marks each session's rollup stale, and its cells are written again, so \
     they get new numbers with the same values",
);

struct Scratch(PathBuf);

impl Deref for Scratch {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An empty app data dir.
fn scratch() -> Scratch {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "edge-deck-upgrade-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("claude")).expect("scratch dir");
    Scratch(dir)
}

/// An app data dir holding the older store.
fn old_store() -> Scratch {
    let dir = scratch();
    open(&dir).execute_batch(OLD_STORE).expect("old store");
    assert_eq!(version(&agents::store_path(&dir)), OLD_VERSION);
    dir
}

fn open(dir: &Path) -> Connection {
    Connection::open(agents::store_path(dir)).expect("open store")
}

fn version(db: &Path) -> i64 {
    Connection::open(db)
        .and_then(|conn| conn.query_row("PRAGMA user_version", [], |row| row.get(0)))
        .expect("user_version")
}

/// Starts the engine on `dir`'s store as the app does, lets it catch up, and
/// stops it.
fn run(dir: &Path) -> Result<(), String> {
    // `gh` answers nothing until the run is over: a reply would rewrite the
    // roster rows, which is the cloud lane's work and not an update's.
    let (over, wait) = mpsc::channel::<()>();
    let wait = std::sync::Mutex::new(wait);
    let gh: cloud::Runner = Box::new(move |_| {
        let _ = wait.lock().map(|wait| wait.recv());
        Err(std::io::Error::other("no gh in tests"))
    });
    let engine = agents::start(
        agents::engine_config(dir.join("claude"), dir, None, gh),
        || {},
    )?;
    let progress = engine.progress();
    let deadline = Instant::now() + Duration::from_secs(60);
    while progress.status() != Status::Live {
        assert!(Instant::now() < deadline, "the engine never caught up");
        std::thread::sleep(Duration::from_millis(10));
    }
    engine.stop();
    drop(over);
    Ok(())
}

fn strings(conn: &Connection, sql: &str) -> Vec<String> {
    conn.prepare(sql)
        .and_then(|mut query| query.query_map([], |row| row.get(0))?.collect())
        .expect(sql)
}

/// Every table of a store: its columns, and its rows as SQL literals, sorted,
/// less what changes by design.
type Tables = BTreeMap<String, (Vec<String>, Vec<String>)>;

/// The tables of `conn`, each read by the columns it has in `like` (by all of
/// them when `like` lacks it), so a column a migration adds is no difference.
fn tables(conn: &Connection, like: &Tables) -> Tables {
    strings(
        conn,
        "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
    )
    .into_iter()
    .map(|table| {
        let columns = match like.get(&table) {
            Some((columns, _)) => columns.clone(),
            None => {
                let mut columns = strings(
                    conn,
                    &format!("SELECT name FROM pragma_table_info('{table}')"),
                );
                let (renumbered, id, _) = COLUMN_BY_DESIGN;
                columns.retain(|column| (table.as_str(), column.as_str()) != (renumbered, id));
                columns
            }
        };
        let literals: Vec<_> = columns.iter().map(|c| format!("quote({c})")).collect();
        let mut rows = strings(
            conn,
            &format!("SELECT {} FROM {table}", literals.join(" || ', ' || ")),
        );
        if table == "meta" {
            rows.retain(|row| {
                !META_BY_DESIGN
                    .iter()
                    .any(|(key, _)| row.starts_with(&format!("'{key}',")))
            });
        }
        rows.sort();
        (table, (columns, rows))
    })
    .collect()
}

/// The store in `dir` is up to date and holds every row of `before`, unchanged
/// and with nothing added.
fn assert_whole(dir: &Path, before: &Tables) {
    let conn = open(dir);
    assert!(strings(&conn, "SELECT \"table\" FROM pragma_foreign_key_check").is_empty());
    let mut after = tables(&conn, before);
    let (_, launches) = after.remove("cloud_launches").expect("0029's table");
    assert_eq!(launches.len(), 1, "0029 is filled from the old events");
    assert_eq!(
        after.keys().collect::<Vec<_>>(),
        before.keys().collect::<Vec<_>>()
    );
    for (table, rows) in before {
        assert_eq!(&after[table], rows, "{table}");
    }
}

#[test]
fn a_store_from_the_last_pin_opens_with_every_row_it_had() {
    let dir = old_store();
    let before = tables(&open(&dir), &Tables::new());
    for (table, (_, rows)) in &before {
        assert!(!rows.is_empty(), "the fixture has no row in {table}");
    }

    run(&dir).expect("starts");

    assert_whole(&dir, &before);
}

/// Each stops the update partway: a table holding the name a migration needs,
/// and the version the store is left at.
const BLOCKERS: [(&str, i64); 2] = [("cloud_launches", 28), ("events_session_requests", 29)];

#[test]
fn an_update_cut_short_is_finished_by_the_next_start() {
    for (name, stopped_at) in BLOCKERS {
        let dir = old_store();
        let before = tables(&open(&dir), &Tables::new());
        open(&dir)
            .execute_batch(&format!("CREATE TABLE {name} (x INTEGER) STRICT"))
            .expect("blocker");

        let error = run(&dir).expect_err("the update stops at the blocker");
        assert!(error.contains(name), "{error}");
        assert_eq!(version(&agents::store_path(&dir)), stopped_at);

        open(&dir)
            .execute_batch(&format!("DROP TABLE {name}"))
            .expect("unblock");
        run(&dir).expect("the next start finishes it");

        assert_whole(&dir, &before);
    }
}
