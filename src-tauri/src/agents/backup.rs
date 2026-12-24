//! A copy of the store from before an update migrates it, beside the store as
//! `<store>.backup-before-v<version it is migrated to>`.
//!
//! It is deleted by the first start that finds the whole update done: nothing
//! to migrate, the agent model rebuilt and no session's rollup stale. The
//! engine does the last two on its own thread after the migrations, and only
//! logs a failure, so the store is asked. The session that finishes an update
//! never deletes its copy, and an update that is never finished keeps it.
//!
//! Only the app that holds `<store>.lock` backs up, migrates or deletes: with a
//! second one running, the first may still be in the session that migrated.
//!
//! The copy is only a safety net: nothing here puts it back.

use std::error::Error;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};

use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags};

/// The `user_version` strate-core's migrations end at. Its own list is private,
/// so a test holds this to the pin.
pub const SCHEMA_VERSION: i64 = 30;

/// The meta `model` a finished rebuild of strate-core's agent model leaves, held
/// to the pin by the same test.
pub const MODEL_VERSION: &str = "4";

const SUFFIX: &str = ".backup-before-v";

/// What [`before_start`] found.
pub(super) struct Before {
    /// To be held for as long as the engine runs; `None` when another copy of
    /// the app holds it, or it cannot be taken.
    pub(super) lock: Option<File>,
    /// Whether the copies may go once the engine is up ([`after_start`]).
    pub(super) finished: bool,
}

/// Before the engine opens the store: takes the lock, and backs the store up
/// when the engine is about to migrate it. On an error the store must not be
/// opened, for then a migration would run with no copy to go back to, or beside
/// another copy of the app.
pub(super) fn before_start(db: &Path) -> Result<Before, String> {
    // Before the store is read: the app that holds it may be migrating.
    let lock = lock(db);
    let finished = prepare(db, lock.as_ref().err())
        .map_err(|e| format!("its store could not be backed up first: {e}"))?;
    Ok(Before {
        finished: finished && lock.is_ok(),
        lock: lock.ok(),
    })
}

/// Once the engine is up on a store that was [`Before::finished`]: the copies
/// are of no more use. One that cannot be deleted waits for the next start.
pub(super) fn after_start(db: &Path) {
    // Asked again, for the engine's start is what notes a re-read of the events
    // that this build owes the store.
    if !open(db).is_ok_and(|store| finished(&store)) {
        return;
    }
    match backups(db) {
        Ok(old) => old.iter().for_each(|backup| remove(&backup.path)),
        Err(e) => eprintln!("the Code engine's old store backups were not listed: {e}"),
    }
}

/// Takes the lock, or says why not. The file stays when the lock goes: deleting
/// it could let two apps each lock a file of that name.
fn lock(db: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(named(db, ".lock"))
        .map_err(|e| format!("its lock file could not be opened: {e}"))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => {
            Err("another copy of the app is running; quit it, then start this one again".into())
        }
        Err(TryLockError::Error(e)) => Err(format!("its lock file could not be locked: {e}")),
    }
}

/// Whether nothing of an update is left to do on a migrated store. A model of
/// another version is still to be rebuilt, and strate-core deletes a session's
/// mark in the transaction that stores its rollup. `false` when it cannot be
/// read.
fn finished(store: &Connection) -> bool {
    store
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM meta WHERE key = 'model' AND value = ?1)
                 AND NOT EXISTS (SELECT 1 FROM meta WHERE key GLOB 'rollup_stale:*')",
            [MODEL_VERSION],
            |row| row.get(0),
        )
        .unwrap_or(false)
}

/// Backs up a store that is to be migrated, unless it is `locked_out` (and why);
/// else says whether it is [`finished`].
fn prepare(db: &Path, locked_out: Option<&String>) -> Result<bool, Box<dyn Error>> {
    let source = if db.try_exists()? {
        Some(open(db)?)
    } else {
        None
    };
    let version = match &source {
        Some(conn) => conn.query_row("PRAGMA user_version", [], |row| row.get(0))?,
        None => 0,
    };
    // A store yet to be made too: the other copy of the app is about to make it.
    if let Some(why) = locked_out.filter(|_| version < SCHEMA_VERSION) {
        return Err(why.as_str().into());
    }
    let Some(source) = source.filter(|_| version > 0) else {
        // There is no store, so a copy is the only one: the user may have
        // cleared the store away to put it back.
        for backup in backups(db)? {
            fs::rename(&backup.path, free_name(db)?)?;
        }
        return Ok(false);
    };
    if version >= SCHEMA_VERSION {
        return Ok(finished(&source));
    }

    let target = named(db, &format!("{SUFFIX}{SCHEMA_VERSION}"));
    for backup in backups(db)? {
        // A copy from before a migration that stopped halfway, at this version,
        // is the one to keep: a new one would hold a half-migrated store.
        if version < backup.target && (1..version).contains(&user_version(&backup.path)?) {
            if backup.path != target {
                // The build that took it aimed lower. Under this build's name
                // it is still known for what it is if this one stops too.
                fs::rename(&backup.path, &target)?;
            }
            return Ok(false);
        }
    }

    let temp = named(db, ".backup-tmp");
    match fs::remove_file(&temp) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
        _ => {}
    }
    copy(&source, &temp, &target).inspect_err(|_| {
        // It may be what filled the disk.
        let _ = fs::remove_file(&temp);
    })?;
    Ok(false)
}

/// Copies the store to `temp`, then gives the finished copy its name.
fn copy(source: &Connection, temp: &Path, target: &Path) -> Result<(), Box<dyn Error>> {
    let into = temp.to_str().ok_or("its path is not Unicode")?;
    // Not a file copy, which would miss the rows still in the -wal.
    source.execute("VACUUM INTO ?1", [into])?;
    // SQLite does not flush the copy. The second flush is for its new name.
    flush(temp)?;
    fs::rename(temp, target)?;
    flush(target)?;
    Ok(())
}

/// Opens the store without creating it, and without moving its -wal into it on
/// close: a backup leaves the store as it was.
fn open(db: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    Ok(conn)
}

struct Backup {
    path: PathBuf,
    /// The version the store was to be migrated to.
    target: i64,
}

fn backups(db: &Path) -> io::Result<Vec<Backup>> {
    let dir = match db.parent().unwrap_or(Path::new("")).read_dir() {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        dir => dir?,
    };
    let mut found = Vec::new();
    for entry in dir {
        let path = entry?.path();
        let target = path
            .to_string_lossy()
            .strip_prefix(&*named(db, SUFFIX).to_string_lossy())
            .and_then(|target| target.parse().ok());
        if let Some(target) = target {
            found.push(Backup { path, target });
        }
    }
    Ok(found)
}

/// The `user_version` in a copy's header, 0 when it is no SQLite file. The copy
/// has no -wal, so the header is all there is to read.
fn user_version(copy: &Path) -> io::Result<i64> {
    let mut header = [0; 64];
    match File::open(copy)?.read_exact(&mut header) {
        Err(e) if e.kind() == ErrorKind::UnexpectedEof => return Ok(0),
        read => read?,
    }
    if !header.starts_with(b"SQLite format 3\0") {
        return Ok(0);
    }
    let [.., a, b, c, d] = header;
    Ok(i32::from_be_bytes([a, b, c, d]).into())
}

/// The first free name for a copy that is never deleted.
fn free_name(db: &Path) -> io::Result<PathBuf> {
    let mut n = 1;
    loop {
        let name = named(db, &format!(".backup-kept-{n}"));
        if !name.try_exists()? {
            return Ok(name);
        }
        n += 1;
    }
}

fn named(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn flush(file: &Path) -> io::Result<()> {
    // Windows flushes only through a handle that can write.
    OpenOptions::new().write(true).open(file)?.sync_all()
}

fn remove(backup: &Path) {
    if let Err(e) = fs::remove_file(backup) {
        eprintln!(
            "the Code engine's old store backup {} was not deleted: {e}",
            backup.display()
        );
    }
}
