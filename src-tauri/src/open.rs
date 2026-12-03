//! Opening a claude.ai page (a cloud session's) in the default browser.
//!
//! Only a plain `https://claude.ai/` URL is opened: the check is pure
//! ([`claude_url`]); the launch is the shell's `open` verb on Windows and an
//! error elsewhere.

/// The one site a URL may open on.
const BASE: &str = "https://claude.ai/";

/// The error for any other URL.
pub const NOT_CLAUDE: &str = "only a https://claude.ai/ page opens";

/// The error off Windows, where nothing is launched.
#[cfg(not(windows))]
pub const NEEDS_WINDOWS: &str = "opening a page needs Windows";

/// Whether `url` is a plain claude.ai page: `https://claude.ai/` exactly,
/// then a path of segments of ASCII letters, digits and `-._~`, none of
/// them `.` or `..`. So no other scheme, host, user or port, and no
/// percent-encoding, whitespace, quote, backslash, query or fragment reaches
/// the shell.
pub fn claude_url(url: &str) -> bool {
    url.strip_prefix(BASE).is_some_and(|path| {
        path.split('/').all(|segment| {
            !matches!(segment, "." | "..")
                && segment
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_' | '~'))
        })
    })
}

/// Opens `url` in the default browser when it is a [`claude_url`].
/// Blocking: call it off the main thread.
pub fn open_url(url: &str) -> Result<(), String> {
    open_with(url, launch)
}

fn open_with(url: &str, launch: impl FnOnce(&str) -> Result<(), String>) -> Result<(), String> {
    if !claude_url(url) {
        return Err(NOT_CLAUDE.to_owned());
    }
    launch(url)
}

/// The shell's `open` verb on `url`, in a COM apartment of this thread's own
/// as `ShellExecuteW` asks.
#[cfg(windows)]
fn launch(url: &str) -> Result<(), String> {
    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{HSTRING, PCWSTR, w};

    let file = HSTRING::from(url);
    // SAFETY: plain COM initialisation of the current (blocking) thread.
    let com = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    // SAFETY: every string outlives the call; the null ones are optional.
    let done = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &file,
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if com.is_ok() {
        // SAFETY: balances the successful CoInitializeEx above.
        unsafe { CoUninitialize() };
    }
    // ShellExecuteW returns a value above 32 on success, an error code else.
    let code = done.0 as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(format!("the browser did not open (error {code})"))
    }
}

#[cfg(not(windows))]
fn launch(_url: &str) -> Result<(), String> {
    Err(NEEDS_WINDOWS.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_claude_ai_page_is_a_claude_url() {
        for good in [
            "https://claude.ai/",
            "https://claude.ai/code/session_lorem1",
            "https://claude.ai/code/session_01AbC-x.y~z",
            "https://claude.ai/code/a/b",
        ] {
            assert!(claude_url(good), "{good}");
        }
    }

    #[test]
    fn anything_else_is_not_a_claude_url() {
        for bad in [
            "",
            "https://claude.ai",
            " https://claude.ai/code/x",
            "https://claude.ai/code/x ",
            "http://claude.ai/code/x",
            "HTTPS://claude.ai/code/x",
            "https://claude.ai.example.com/code/x",
            "https://claude.ai@example.com/code/x",
            "https://user@claude.ai/code/x",
            "https://claude.ai:8443/code/x",
            "https://example.com/https://claude.ai/code/x",
            "file:///C:/Windows/System32/calc.exe",
            "https://claude.ai/code/../settings",
            "https://claude.ai/code/./x",
            "https://claude.ai/code/%2e%2e/settings",
            "https://claude.ai/code/a b",
            "https://claude.ai/code/a\tb",
            "https://claude.ai/code/a\"b",
            "https://claude.ai/code/a\\b",
            "https://claude.ai/code/x?next=/settings",
            "https://claude.ai/code/x#y",
        ] {
            assert!(!claude_url(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_claude_url_is_launched_as_given() {
        let mut launched = None;
        let got = open_with("https://claude.ai/code/session_lorem1", |url| {
            launched = Some(url.to_owned());
            Ok(())
        });
        assert_eq!(got, Ok(()));
        assert_eq!(
            launched.as_deref(),
            Some("https://claude.ai/code/session_lorem1")
        );
    }

    #[test]
    fn a_launch_failure_is_the_error() {
        let got = open_with("https://claude.ai/code/x", |_| Err("no browser".into()));
        assert_eq!(got, Err("no browser".to_string()));
    }

    #[test]
    fn any_other_url_is_refused_and_never_launched() {
        let mut launched = false;
        let got = open_with("https://example.com/x", |_| {
            launched = true;
            Ok(())
        });
        assert_eq!(got, Err(NOT_CLAUDE.to_string()));
        assert!(!launched);
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_a_claude_url_is_an_error_not_a_launch() {
        assert_eq!(
            open_url("https://claude.ai/code/x"),
            Err(NEEDS_WINDOWS.to_string())
        );
        assert_eq!(
            open_url("https://example.com/x"),
            Err(NOT_CLAUDE.to_string())
        );
    }
}
