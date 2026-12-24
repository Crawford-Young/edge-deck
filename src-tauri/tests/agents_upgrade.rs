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
use strate_core::engine::{Engine, Status};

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

/// Opens a store and, on close, leaves its -wal as it is.
fn open_without_checkpoint(db: &Path) -> Connection {
    let conn = Connection::open(db).expect("open store");
    conn.set_db_config(
        rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
        true,
    )
    .expect("no checkpoint on close");
    conn
}

fn version(db: &Path) -> i64 {
    Connection::open(db)
        .and_then(|conn| conn.query_row("PRAGMA user_version", [], |row| row.get(0)))
        .expect("user_version")
}

/// A copy of the app running on a store.
struct App {
    engine: Engine,
    /// `gh` answers nothing until this is gone: a reply would rewrite the
    /// roster rows, which is the cloud lane's work and not an update's.
    over: mpsc::Sender<()>,
}

impl App {
    fn stop(self) {
        self.engine.stop();
        drop(self.over);
    }
}

/// Starts the engine on `dir`'s store as the app does, and lets it catch up.
fn start(dir: &Path) -> Result<App, String> {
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
    Ok(App { engine, over })
}

/// [`start`], then stops it.
fn run(dir: &Path) -> Result<(), String> {
    start(dir).map(App::stop)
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

/// The files beside the store whose name says backup, sorted.
fn backups(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .expect("app data dir")
        .map(|entry| entry.expect("entry").file_name().into_string().unwrap())
        .filter(|name| name.contains("backup"))
        .collect();
    names.sort();
    names
}

fn backup_name(target: i64) -> String {
    format!("edge-deck-agents.db.backup-before-v{target}")
}

/// The backup an update to this build's version leaves.
fn current_backup() -> String {
    backup_name(agents::SCHEMA_VERSION)
}

/// An empty store at `version`.
fn stub(path: &Path, version: i64) {
    Connection::open(path)
        .and_then(|conn| {
            conn.execute_batch(&format!(
                "CREATE TABLE stub (x); PRAGMA user_version = {version}"
            ))
        })
        .expect("stub");
}

#[test]
fn a_new_store_ends_at_the_versions_the_backup_goes_by() {
    let dir = scratch();
    let db = agents::store_path(&dir);
    drop(strate_core::store::Store::open(&db).expect("new store"));
    assert_eq!(
        version(&db),
        agents::SCHEMA_VERSION,
        "a strate-core pin that adds migrations needs SCHEMA_VERSION moved with it"
    );
    assert_eq!(
        strings(&open(&dir), "SELECT value FROM meta WHERE key = 'model'"),
        [agents::MODEL_VERSION],
        "a strate-core pin that moves its model version needs MODEL_VERSION moved with it"
    );
}

#[test]
fn an_update_leaves_a_copy_of_the_old_store_until_the_start_after_it() {
    let dir = old_store();
    let db = agents::store_path(&dir);
    // The last row is only in the -wal, as after a crash or a kill.
    let writer = open_without_checkpoint(&db);
    writer
        .execute_batch("PRAGMA journal_mode = WAL; INSERT INTO meta VALUES ('late', 'lorem')")
        .expect("late row");
    drop(writer);
    let main_file_only = dir.join("main-file-only.db");
    std::fs::copy(&db, &main_file_only).expect("copy");
    let late = "SELECT value FROM meta WHERE key = 'late'";
    assert!(strings(&Connection::open(&main_file_only).unwrap(), late).is_empty());
    let before = tables(&open_without_checkpoint(&db), &Tables::new());

    run(&dir).expect("updates");

    assert_eq!(version(&db), agents::SCHEMA_VERSION);
    assert_eq!(backups(&dir), [current_backup()]);
    let backup = dir.join(current_backup());
    assert_eq!(version(&backup), OLD_VERSION);
    let copy = Connection::open(&backup).expect("open backup");
    assert_eq!(strings(&copy, "PRAGMA integrity_check"), ["ok"]);
    assert_eq!(strings(&copy, late), ["lorem"]);
    assert_eq!(tables(&copy, &Tables::new()), before);
    drop(copy);

    run(&dir).expect("starts with nothing to update");
    assert_eq!(backups(&dir), [""; 0]);
    assert_whole(&dir, &before);
}

#[test]
fn a_store_that_cannot_be_backed_up_is_not_updated() {
    // Something else holds the name the copy is written under, or the copy's own.
    for name in ["edge-deck-agents.db.backup-tmp", &current_backup()] {
        let dir = old_store();
        let db = agents::store_path(&dir);
        let before = tables(&open(&dir), &Tables::new());
        std::fs::create_dir_all(dir.join(name).join("full")).expect("in the way");

        let error = run(&dir).expect_err("no backup, no update");

        assert!(error.contains("did not start"), "{error}");
        assert!(error.contains("backed up"), "{error}");
        assert_eq!(version(&db), OLD_VERSION);
        assert_eq!(tables(&open(&dir), &Tables::new()), before);

        std::fs::remove_dir_all(dir.join(name)).expect("clear the way");
        run(&dir).expect("the next start backs up and updates");
        assert_eq!(backups(&dir), [current_backup()]);
        assert_whole(&dir, &before);
    }
}

#[test]
fn a_copy_that_fails_partway_leaves_nothing_behind() {
    // One bad page: the store opens, but cannot be copied whole.
    let dir = old_store();
    let db = agents::store_path(&dir);
    let page: u32 = open(&dir)
        .query_row(
            "SELECT rootpage FROM sqlite_schema WHERE name = 'events'",
            [],
            |row| row.get(0),
        )
        .expect("events page");
    let mut bytes = std::fs::read(&db).expect("store");
    let end = usize::try_from(page).expect("page") * 4096;
    bytes[end - 4096..end].fill(0xff);
    std::fs::write(&db, &bytes).expect("bad page");

    let error = run(&dir).expect_err("no backup, no update");

    assert!(error.contains("backed up"), "{error}");
    assert_eq!(std::fs::read(&db).expect("store"), bytes);
    assert_eq!(backups(&dir), [""; 0]);
}

#[test]
fn an_update_cut_short_keeps_the_copy_from_before_it() {
    let dir = old_store();
    let (blocker, stopped_at) = BLOCKERS[0];
    open(&dir)
        .execute_batch(&format!("CREATE TABLE {blocker} (x INTEGER) STRICT"))
        .expect("blocker");
    for _ in 0..2 {
        run(&dir).expect_err("the update stops at the blocker");
        assert_eq!(version(&agents::store_path(&dir)), stopped_at);
        assert_eq!(backups(&dir), [current_backup()]);
        assert_eq!(version(&dir.join(current_backup())), OLD_VERSION);
    }

    open(&dir)
        .execute_batch(&format!("DROP TABLE {blocker}"))
        .expect("unblock");
    run(&dir).expect("finishes");
    assert_eq!(version(&dir.join(current_backup())), OLD_VERSION);
    run(&dir).expect("starts with nothing to update");
    assert_eq!(backups(&dir), [""; 0]);
}

#[test]
fn a_copy_kept_from_an_older_builds_update_is_renamed_for_this_one() {
    // An older build stopped at this version on its way to the next one.
    let dir = old_store();
    stub(&dir.join(backup_name(OLD_VERSION + 1)), OLD_VERSION - 1);

    run(&dir).expect("updates");

    assert_eq!(backups(&dir), [current_backup()]);
    assert_eq!(version(&dir.join(current_backup())), OLD_VERSION - 1);
}

#[test]
fn a_copy_of_no_use_is_replaced() {
    // Taken before an update that never began, or no store at all.
    let never_began = (current_backup(), Some(OLD_VERSION));
    let unnumbered = (current_backup(), Some(0));
    let junk = (current_backup(), None);
    for (name, old) in [never_began, unnumbered, junk] {
        let dir = old_store();
        let before = tables(&open(&dir), &Tables::new());
        match old {
            Some(old) => stub(&dir.join(&name), old),
            None => std::fs::write(dir.join(&name), "lorem").expect("junk"),
        }

        run(&dir).expect("updates");

        assert_eq!(backups(&dir), [current_backup()], "{name} at {old:?}");
        let copy = Connection::open(dir.join(current_backup())).expect("open backup");
        assert_eq!(tables(&copy, &Tables::new()), before, "{name} at {old:?}");
    }
}

#[test]
fn a_copy_from_an_earlier_update_stays_until_this_one_is_finished() {
    let dir = old_store();
    let both = [backup_name(OLD_VERSION), current_backup()];
    stub(&dir.join(&both[0]), OLD_VERSION - 1);
    let (blocker, _) = BLOCKERS[0];
    open(&dir)
        .execute_batch(&format!("CREATE TABLE {blocker} (x INTEGER) STRICT"))
        .expect("blocker");
    run(&dir).expect_err("the update stops at the blocker");
    assert_eq!(backups(&dir), both);

    open(&dir)
        .execute_batch(&format!("DROP TABLE {blocker}"))
        .expect("unblock");
    run(&dir).expect("finishes");
    assert_eq!(backups(&dir), both);
    run(&dir).expect("starts with nothing to update");
    assert_eq!(backups(&dir), [""; 0]);
}

/// What an update owes the store once its migrations are done, each with a
/// table that work writes to and a query that finds it still owed.
const OWED: [(&str, &str); 2] = [
    (
        "edges",
        "SELECT value FROM meta WHERE key = 'model' AND value = '3'",
    ),
    (
        "audit_cells",
        "SELECT key FROM meta WHERE key LIKE 'rollup_stale:%'",
    ),
];

/// Makes every write of a row to `table` fail, until [`unbreak`].
fn break_writes(dir: &Path, table: &str) {
    open(dir)
        .execute_batch(&format!(
            "CREATE TRIGGER broken BEFORE INSERT ON {table}
             BEGIN SELECT RAISE(ABORT, 'lorem'); END"
        ))
        .expect("trigger");
}

fn unbreak(dir: &Path) {
    open(dir)
        .execute_batch("DROP TRIGGER broken")
        .expect("unbreak");
}

#[test]
fn an_update_whose_last_work_fails_keeps_the_copy_until_the_start_after_it_is_done() {
    for (table, owed) in OWED {
        let dir = old_store();
        let before = tables(&open(&dir), &Tables::new());
        break_writes(&dir, table);
        for _ in 0..3 {
            run(&dir).expect("starts: the migrations themselves are done");
            assert_eq!(version(&agents::store_path(&dir)), agents::SCHEMA_VERSION);
            assert!(!strings(&open(&dir), owed).is_empty(), "{table}: not owed");
            assert_eq!(backups(&dir), [current_backup()], "{table}");
        }
        assert_eq!(version(&dir.join(current_backup())), OLD_VERSION);

        unbreak(&dir);
        run(&dir).expect("finishes");
        assert!(strings(&open(&dir), owed).is_empty(), "{table}: still owed");
        assert_eq!(backups(&dir), [current_backup()], "{table}");
        run(&dir).expect("starts with nothing to update");
        assert_eq!(backups(&dir), [""; 0], "{table}");
        assert_whole(&dir, &before);
    }
}

#[test]
fn an_update_stopped_before_it_wrote_down_what_it_owes_keeps_the_copy() {
    // strate-core notes a re-read of the events in a transaction after the
    // migrations, so until the next start the store looks finished.
    let dir = old_store();
    run(&dir).expect("updates");
    open(&dir)
        .execute_batch("UPDATE meta SET value = '5' WHERE key = 'rollup'")
        .expect("a re-read not noted yet");
    let (table, owed) = OWED[1];
    break_writes(&dir, table);
    assert!(strings(&open(&dir), owed).is_empty());

    run(&dir).expect("starts");

    assert!(!strings(&open(&dir), owed).is_empty());
    assert_eq!(backups(&dir), [current_backup()]);
}

#[test]
fn a_second_copy_of_the_app_leaves_the_backup_to_the_first() {
    let dir = old_store();
    let first = start(&dir).expect("updates");
    for _ in 0..2 {
        run(&dir).expect("a second copy starts beside it");
        assert_eq!(backups(&dir), [current_backup()]);
    }

    first.stop();
    run(&dir).expect("starts with nothing to update");
    assert_eq!(backups(&dir), [""; 0]);
}

fn lock_path(dir: &Path) -> PathBuf {
    dir.join("edge-deck-agents.db.lock")
}

#[test]
fn a_store_another_copy_of_the_app_has_open_is_neither_backed_up_nor_updated() {
    let dir = old_store();
    let db = agents::store_path(&dir);
    let bytes = std::fs::read(&db).expect("store");
    let other = std::fs::File::create(lock_path(&dir)).expect("lock file");
    other.try_lock().expect("lock");

    let error = run(&dir).expect_err("the other copy has it");

    assert!(error.contains("did not start"), "{error}");
    assert!(
        error.contains("another copy of the app is running"),
        "{error}"
    );
    assert_eq!(std::fs::read(&db).expect("store"), bytes);
    assert_eq!(backups(&dir), [""; 0]);

    // Nor is a store made where the other copy is about to make one.
    std::fs::remove_file(&db).expect("no store");
    stub(&dir.join(current_backup()), OLD_VERSION);
    run(&dir).expect_err("the other copy has it");
    assert!(!db.exists());
    assert_eq!(backups(&dir), [current_backup()]);

    drop(other);
    std::fs::remove_file(dir.join(current_backup())).expect("no copy");
    std::fs::write(&db, bytes).expect("store");
    run(&dir).expect("updates once the other copy is gone");
    assert_eq!(backups(&dir), [current_backup()]);
}

#[test]
fn a_lock_that_cannot_be_taken_stops_an_update_and_nothing_else() {
    let dir = old_store();
    std::fs::create_dir(lock_path(&dir)).expect("in the way");
    let error = run(&dir).expect_err("no lock, no update");
    assert!(error.contains("lock"), "{error}");
    assert!(!error.contains("another copy"), "{error}");
    assert_eq!(version(&agents::store_path(&dir)), OLD_VERSION);

    std::fs::remove_dir(lock_path(&dir)).expect("clear the way");
    run(&dir).expect("updates");
    std::fs::remove_file(lock_path(&dir)).expect("the lock file");
    std::fs::create_dir(lock_path(&dir)).expect("in the way");
    run(&dir).expect("starts with nothing to update");
    assert_eq!(backups(&dir), [current_backup()]);
}

#[test]
fn a_new_or_current_store_gets_no_copy() {
    let dir = scratch();
    for _ in 0..2 {
        run(&dir).expect("starts");
        assert_eq!(backups(&dir), [""; 0]);
    }
}

#[test]
fn a_copy_that_cannot_be_deleted_does_not_stop_the_start() {
    let dir = scratch();
    run(&dir).expect("a current store");
    std::fs::create_dir(dir.join(current_backup())).expect("not a file");
    run(&dir).expect("starts all the same");
}

#[test]
fn a_store_newer_than_this_build_keeps_its_copy() {
    let dir = scratch();
    stub(&agents::store_path(&dir), agents::SCHEMA_VERSION + 1);
    stub(&dir.join(current_backup()), OLD_VERSION);
    run(&dir).expect_err("strate-core refuses it");
    assert_eq!(backups(&dir), [current_backup()]);
}

#[test]
fn a_copy_whose_store_is_gone_is_put_aside_and_never_deleted() {
    // The user cleared the store away, say to put the copy back.
    let dir = scratch();
    let db = agents::store_path(&dir);
    let kept = |n: u32| format!("edge-deck-agents.db.backup-kept-{n}");

    stub(&dir.join(current_backup()), OLD_VERSION);
    run(&dir).expect("starts afresh");
    run(&dir).expect("starts with nothing to update");
    assert_eq!(backups(&dir), [kept(1)]);

    std::fs::write(&db, "").expect("an empty file is no store either");
    for side in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(dir.join(format!("edge-deck-agents.db{side}")));
    }
    stub(&dir.join(current_backup()), OLD_VERSION);
    run(&dir).expect("starts afresh");
    run(&dir).expect("starts with nothing to update");
    assert_eq!(backups(&dir), [kept(1), kept(2)]);
    assert_eq!(version(&dir.join(kept(1))), OLD_VERSION);
}
