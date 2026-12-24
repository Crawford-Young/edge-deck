//! A copy of the store from before an update migrates it, beside the store as
//! `<store>.backup-before-v<version it is migrated to>`.
//!
//! One is kept until the first start after the migration that has nothing to
//! migrate, so it outlasts the whole session that migrated. It is only a
//! safety net: nothing here puts it back.

use std::error::Error;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};

use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags};

/// The `user_version` strate-core's migrations end at. Its own list is private,
/// so a test holds this to the pin.
pub const SCHEMA_VERSION: i64 = 30;

const SUFFIX: &str = ".backup-before-v";

/// Before the engine opens the store: backs it up when the engine is about to
/// migrate it, and says whether it is. On an error the store must not be
/// opened, for then a migration would run with no copy to go back to.
pub(super) fn before_start(db: &Path) -> Result<bool, String> {
    prepare(db).map_err(|e| format!("its store could not be backed up first: {e}"))
}

/// After a start that had nothing to migrate: the copies are of no more use. One
/// that cannot be deleted waits for the next start.
pub(super) fn after_start(db: &Path) {
    match backups(db) {
        Ok(old) => old.iter().for_each(|backup| remove(&backup.path)),
        Err(e) => eprintln!("the Code engine's old store backups were not listed: {e}"),
    }
}

fn prepare(db: &Path) -> Result<bool, Box<dyn Error>> {
    let source = if db.try_exists()? {
        Some(open(db)?)
    } else {
        None
    };
    let version = match &source {
        Some(conn) => conn.query_row("PRAGMA user_version", [], |row| row.get(0))?,
        None => 0,
    };
    let Some(source) = source.filter(|_| version > 0) else {
        // There is no store, so a copy is the only one: the user may have
        // cleared the store away to put it back.
        for backup in backups(db)? {
            fs::rename(&backup.path, free_name(db)?)?;
        }
        return Ok(false);
    };
    if version >= SCHEMA_VERSION {
        return Ok(false);
    }

    let target = named(db, &format!("{SUFFIX}{SCHEMA_VERSION}"));
    let old = backups(db)?;
    for backup in &old {
        // A copy from before a migration that stopped halfway, at this version,
        // is the one to keep: a new one would hold a half-migrated store.
        if version < backup.target && (1..version).contains(&user_version(&backup.path)?) {
            if backup.path != target {
                // The build that took it aimed lower. Under this build's name
                // it is still known for what it is if this one stops too.
                fs::rename(&backup.path, &target)?;
            }
            return Ok(true);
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
    old.iter()
        .filter(|backup| backup.path != target)
        .for_each(|backup| remove(&backup.path));
    Ok(true)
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
