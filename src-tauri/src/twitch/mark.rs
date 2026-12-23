//! An unfinished sign-out (one the credential store refused, the user's or one
//! forced by Twitch refusing the tokens; or one still waiting when the app
//! exits), remembered across restarts: a marker file in the app data dir that
//! holds no tokens. The worker sees only the `SignOutMark` trait, so tests hand
//! it an in-memory fake.

use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;

/// The marker's file name in the app data dir.
pub const FILE_NAME: &str = "twitch-sign-out-pending";

/// What the marker says. Never the tokens.
const CONTENT: &str = "A Twitch sign-out was not finished, or the credential store kept tokens \
    Twitch refused; edge-deck deletes them at the next start.\n";

pub trait SignOutMark: Send + Sync {
    /// Whether a sign-out is still to be finished.
    fn is_set(&self) -> bool;
    fn set(&self) -> Result<(), String>;
    /// Fine when it is not set.
    fn clear(&self) -> Result<(), String>;
}

/// The marker as a file at `path`, or every call failing with its error.
pub struct FileMark {
    path: Result<PathBuf, String>,
}

impl FileMark {
    pub fn new(path: Result<PathBuf, String>) -> Self {
        Self { path }
    }

    fn path(&self) -> Result<&PathBuf, String> {
        self.path.as_ref().map_err(Clone::clone)
    }
}

impl SignOutMark for FileMark {
    fn is_set(&self) -> bool {
        self.path().is_ok_and(|path| path.exists())
    }

    fn set(&self) -> Result<(), String> {
        let path = self.path()?;
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        fs::write(path, CONTENT).map_err(|e| e.to_string())
    }

    fn clear(&self) -> Result<(), String> {
        match fs::remove_file(self.path()?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh directory of this test's own under the temp dir.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "edge-deck-twitch-mark-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn set_writes_the_marker_into_a_new_dir_and_clear_removes_it() {
        let dir = scratch("cycle");
        let path = dir.join("data").join(FILE_NAME);
        let mark = FileMark::new(Ok(path.clone()));
        assert!(!mark.is_set());
        mark.set().unwrap();
        assert!(mark.is_set());
        assert_eq!(fs::read_to_string(&path).unwrap(), CONTENT);
        // Setting it again is fine.
        mark.set().unwrap();
        mark.clear().unwrap();
        assert!(!mark.is_set());
        assert!(!path.exists());
        // Clearing when there is none is fine.
        mark.clear().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_marker_holds_no_tokens() {
        assert!(!CONTENT.contains("synthetic"));
        assert!(CONTENT.contains("Twitch"));
    }

    #[test]
    fn file_failures_are_messages() {
        let dir = scratch("blocked");
        fs::create_dir_all(&dir).unwrap();
        // A file where the marker's dir should be.
        let blocker = dir.join("data");
        fs::write(&blocker, "").unwrap();
        let mark = FileMark::new(Ok(blocker.join(FILE_NAME)));
        assert!(mark.set().is_err());
        assert!(!mark.is_set());
        // A directory where the marker file should be cannot be removed as one.
        let taken = dir.join("taken");
        fs::create_dir_all(&taken).unwrap();
        let mark = FileMark::new(Ok(taken));
        assert!(mark.clear().is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn without_a_path_every_call_fails() {
        let mark = FileMark::new(Err("no app data dir".into()));
        assert!(!mark.is_set());
        assert_eq!(mark.set(), Err("no app data dir".into()));
        assert_eq!(mark.clear(), Err("no app data dir".into()));
    }
}
