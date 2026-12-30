//! One copy of the app per data dir.
//!
//! The single-instance plugin ends a second start and raises the running
//! window. On Windows it lets the second start run when its mutex cannot be
//! made, which includes a running copy that is elevated, and it does not see a
//! copy in another logon session. This lock on a file beside the store does.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::Path;

/// The lock file's name under the app data dir.
const LOCK_FILE: &str = "instance.lock";

/// What [`claim`] found.
#[derive(Debug)]
pub enum Claim {
    /// This is the only copy: keep the file open for as long as the app runs.
    Sole(File),
    /// Another copy holds the lock.
    Taken,
    /// Whether another copy runs cannot be told, and why.
    Unknown(String),
}

/// Takes the lock under `app_data`, making the dir if need be. The file stays
/// when the lock goes: deleting it could let two copies each lock a file of
/// that name.
pub fn claim(app_data: &Path) -> Claim {
    let taken = open(app_data)
        .map_err(TryLockError::Error)
        .and_then(|file| file.try_lock().map(|()| file));
    match taken {
        Ok(file) => Claim::Sole(file),
        Err(TryLockError::WouldBlock) => Claim::Taken,
        Err(TryLockError::Error(e)) => {
            Claim::Unknown(format!("the instance lock could not be taken: {e}"))
        }
    }
}

/// Runs `start`, which starts the Code engine, unless `sole` says why it cannot
/// be told that no other copy runs. The store is backed up, migrated and its
/// backups deleted only from inside `start`.
pub fn when_sole<T>(
    sole: Result<(), String>,
    start: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    sole.map_err(|why| format!("the Code engine did not start: {why}"))?;
    start()
}

fn open(app_data: &Path) -> std::io::Result<File> {
    fs::create_dir_all(app_data)?;
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(app_data.join(LOCK_FILE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A fresh dir for one test.
    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("edge-deck-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn the_first_copy_takes_the_lock_and_makes_the_data_dir() {
        let data = temp("instance-first").join("not-yet-there");
        assert!(matches!(claim(&data), Claim::Sole(_)));
        assert!(data.join(LOCK_FILE).is_file());
        fs::remove_dir_all(data.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_second_copy_is_refused_while_the_first_holds_the_lock() {
        let data = temp("instance-second");
        let first = claim(&data);
        assert!(matches!(first, Claim::Sole(_)));
        assert!(matches!(claim(&data), Claim::Taken));
        drop(first);
        assert!(matches!(claim(&data), Claim::Sole(_)));
        fs::remove_dir_all(&data).unwrap();
    }

    #[test]
    fn a_lock_file_that_cannot_be_made_says_why() {
        let data = temp("instance-unknown");
        fs::create_dir_all(&data).unwrap();
        // A dir where the lock file goes cannot be opened as one.
        fs::create_dir(data.join(LOCK_FILE)).unwrap();
        let Claim::Unknown(why) = claim(&data) else {
            panic!("claimed a lock on a dir");
        };
        assert!(
            why.starts_with("the instance lock could not be taken: "),
            "{why}"
        );
        fs::remove_dir_all(&data).unwrap();
    }

    #[test]
    fn the_engine_starts_only_when_no_other_copy_can_be_running() {
        let mut started = 0;
        let mut start = || {
            started += 1;
            Ok(())
        };
        assert_eq!(
            when_sole(Err("no lock".into()), &mut start),
            Err("the Code engine did not start: no lock".to_string())
        );
        assert_eq!(when_sole(Ok(()), &mut start), Ok(()));
        assert_eq!(started, 1);
    }
}
