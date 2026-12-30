//! Running `gh`: the login once, then one GraphQL search per refresh.

use std::io::{ErrorKind, Read};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use super::refresher::Fetched;
use super::{Failure, GithubStatus, classify_failure, lock, parse_snapshot};

/// Both searches in one request. The search strings are variables, so a login
/// is never interpolated into the query text.
pub const QUERY: &str = "query($prQuery:String!,$issueQuery:String!){viewer{login} prs:search(query:$prQuery,type:ISSUE,first:50){issueCount nodes{...on PullRequest{number title url isDraft repository{nameWithOwner} commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}} issues:search(query:$issueQuery,type:ISSUE,first:50){issueCount nodes{...on Issue{number title url repository{nameWithOwner}}}}}";

/// The longest a single `gh` run may take before it is killed and counted as an
/// error, so a hung network call can't stall the refresher forever. App exit
/// joins the worker (`Refresher::stop`), so it can wait up to this long per run:
/// about twice this on the first refresh (the login run, then the search run)
/// and on a refresh that finds the account switched (a second search run).
const TIMEOUT: Duration = Duration::from_secs(20);

/// How often a running `gh` is checked for exit.
const POLL: Duration = Duration::from_millis(25);

/// A GitHub login: 1 to 39 ASCII letters, digits and `-`. An Enterprise managed
/// user's is `name_shortcode`: one `_`, with letters and digits after it.
pub fn valid_login(login: &str) -> bool {
    let (name, code) = match login.split_once('_') {
        Some((name, code)) => (name, Some(code)),
        None => (login, None),
    };
    login.len() <= 39
        && !name.is_empty()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && code
            .is_none_or(|code| !code.is_empty() && code.bytes().all(|b| b.is_ascii_alphanumeric()))
}

fn login_args() -> Vec<String> {
    ["api", "user", "--jq", ".login"].map(String::from).to_vec()
}

/// The PR search is the user's own PRs anywhere; the issue search is every in-progress issue
/// the user is involved in (author, assignee, mentioned or commenter), in any repo or org (#10).
fn snapshot_args(login: &str) -> Vec<String> {
    vec![
        "api".into(),
        "graphql".into(),
        "-f".into(),
        format!("query={QUERY}"),
        "-f".into(),
        format!("prQuery=is:pr is:open author:{login} archived:false sort:updated-desc"),
        "-f".into(),
        format!(
            "issueQuery=is:issue is:open label:in-progress involves:{login} archived:false sort:updated-desc"
        ),
    ]
}

/// The valid `data.viewer.login` of a search response, if it has one.
fn viewer_login(json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let login = value.pointer("/data/viewer/login")?.as_str()?;
    valid_login(login).then(|| login.to_string())
}

/// One refresh through `run` (a `gh` invocation: args in, stdout or the
/// [`Failure`] out). The login is cached after its first success and
/// replaced when a search reports a different signed-in account.
pub struct Gh<R> {
    run: R,
    login: Mutex<Option<String>>,
}

impl<R: Fn(&[String]) -> Result<String, E>, E: Into<Failure>> Gh<R> {
    pub fn new(run: R) -> Self {
        Self {
            run,
            login: Mutex::new(None),
        }
    }

    pub fn fetch(&self) -> Fetched {
        let login = self.login()?;
        let mut json = self.search(&login)?;
        // The search also names the signed-in account. When that is not the
        // cached login, `gh auth switch` happened: remember it and search again.
        if let Some(viewer) = viewer_login(&json).filter(|v| *v != login) {
            *lock(&self.login) = Some(viewer.clone());
            json = self.search(&viewer)?;
        }
        parse_snapshot(&json).map_err(|_| GithubStatus::Error)
    }

    /// The search response. `gh` fails a reply that carries `errors`, even one
    /// with data beside them: that data is still the answer.
    fn search(&self, login: &str) -> Result<String, GithubStatus> {
        (self.run)(&snapshot_args(login)).or_else(|failure| {
            let Failure { status, stdout } = failure.into();
            let partial = status == GithubStatus::Error
                && parse_snapshot(&stdout).is_ok_and(|lists| lists.partial);
            if partial { Ok(stdout) } else { Err(status) }
        })
    }

    fn login(&self) -> Result<String, GithubStatus> {
        let mut cached = lock(&self.login);
        if let Some(login) = cached.as_ref() {
            return Ok(login.clone());
        }
        let stdout = (self.run)(&login_args()).map_err(|e| e.into().status)?;
        let login = stdout.trim();
        if !valid_login(login) {
            return Err(GithubStatus::Error);
        }
        *cached = Some(login.to_string());
        Ok(login.to_string())
    }
}

/// Run the real `gh` with `args`.
/// `gh` is looked up on the `PATH` the app started with, so a fresh install is
/// not seen there until restart; when it is not found, the default install
/// location (`%ProgramFiles%\GitHub CLI`) is tried once. Only an install there
/// is picked up without a restart.
pub fn run_gh(args: &[String]) -> Result<String, GithubStatus> {
    run_gh_reply(args).map_err(|failure| failure.status)
}

/// [`run_gh`], keeping what a failed run printed: the panel's [`Gh`] reads it.
pub fn run_gh_reply(args: &[String]) -> Result<String, Failure> {
    with_fallback(
        args,
        |program, args| run(program, args, TIMEOUT),
        std::env::var_os("ProgramFiles").as_deref(),
        std::path::Path::is_file,
    )
}

/// `run` (a `gh` invocation, [`run_gh`] in the app) as strate-core's cloud
/// roster runner, so the roster is read through the same `gh` and login as
/// this panel. A failure becomes a few words strate-core shows after `gh: `.
pub fn roster_runner(
    run: impl Fn(&[String]) -> Result<String, GithubStatus> + Send + 'static,
) -> strate_core::cloud::Runner {
    Box::new(move |args| {
        run(args)
            .map(String::into_bytes)
            .map_err(|status| std::io::Error::other(roster_failure(status)))
    })
}

fn roster_failure(status: GithubStatus) -> &'static str {
    match status {
        GithubStatus::GhMissing => "not installed",
        GithubStatus::SignedOut => "signed out",
        GithubStatus::Loading | GithubStatus::Ok | GithubStatus::Error => "the request failed",
    }
}

/// The retry logic of `run_gh`, with the process `run`ner and the file check
/// injected: `gh` first, and only when it is missing the install under
/// `program_files`, if that file exists. Any other first result is returned as is.
fn with_fallback<E: From<GithubStatus> + PartialEq>(
    args: &[String],
    run: impl Fn(&std::path::Path, &[String]) -> Result<String, E>,
    program_files: Option<&std::ffi::OsStr>,
    is_file: impl Fn(&std::path::Path) -> bool,
) -> Result<String, E> {
    let first = run(std::path::Path::new("gh"), args);
    if !matches!(&first, Err(e) if *e == E::from(GithubStatus::GhMissing)) {
        return first;
    }
    match gh_fallback(program_files) {
        Some(path) if is_file(&path) => run(&path, args),
        _ => first,
    }
}

/// Where the default gh install lives under `program_files`, if that is known.
fn gh_fallback(program_files: Option<&std::ffi::OsStr>) -> Option<std::path::PathBuf> {
    program_files.map(|dir| std::path::Path::new(dir).join("GitHub CLI").join("gh.exe"))
}

/// Read `pipe` to its end on its own thread, so a full pipe never blocks the
/// child. The bytes arrive once every holder of the pipe has closed it.
fn drain(pipe: Option<impl Read + Send + 'static>) -> Receiver<Vec<u8>> {
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes);
        }
        let _ = send.send(bytes);
    });
    receive
}

/// What `pipe` carried, if it was closed by `deadline`.
fn read_by(pipe: &Receiver<Vec<u8>>, deadline: Instant) -> Option<Vec<u8>> {
    pipe.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()
}

/// Run `program` with `args` (no shell), without a console window on Windows.
/// Stdout on success; otherwise the [`Failure`]. Killed after `timeout`, which
/// also bounds the wait for a pipe that something `gh` started still holds.
fn run(
    program: impl AsRef<std::ffi::OsStr>,
    args: &[String],
    timeout: Duration,
) -> Result<String, Failure> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|e| classify_failure(e.kind() == ErrorKind::NotFound, None, ""))?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(POLL),
            // Timed out, or the wait itself failed. The drain threads end when
            // the pipes close; nothing waits for them.
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(GithubStatus::Error.into());
            }
        }
    };
    if status.success() {
        read_by(&stdout, deadline)
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or_else(|| GithubStatus::Error.into())
    } else {
        let stderr = read_by(&stderr, deadline).unwrap_or_default();
        let stderr = String::from_utf8_lossy(&stderr);
        let stdout = read_by(&stdout, deadline).unwrap_or_default();
        Err(Failure {
            status: classify_failure(false, status.code(), &stderr),
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::Lists;
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Arc;

    #[test]
    fn gh_fallback_is_the_default_install_under_program_files() {
        let got = gh_fallback(Some(std::ffi::OsStr::new("C:\\Program Files")));
        let want = std::path::Path::new("C:\\Program Files")
            .join("GitHub CLI")
            .join("gh.exe");
        assert_eq!(got, Some(want));
    }

    #[test]
    fn gh_fallback_is_none_without_program_files() {
        assert_eq!(gh_fallback(None), None);
    }

    type Reply = Result<String, GithubStatus>;
    type Calls = Arc<Mutex<Vec<Vec<String>>>>;

    /// `with_fallback` over a fake runner serving `replies` in order. Returns
    /// the result and the programs the runner was asked to start.
    fn fallback_run(
        replies: Vec<Reply>,
        program_files: Option<&str>,
        file_exists: bool,
    ) -> (Reply, Vec<std::path::PathBuf>) {
        let queue = Mutex::new(VecDeque::from(replies));
        let programs = Mutex::new(Vec::new());
        let got = with_fallback(
            &strings(&["api", "user"]),
            |program: &std::path::Path, _args: &[String]| {
                programs.lock().unwrap().push(program.to_path_buf());
                queue
                    .lock()
                    .unwrap()
                    .pop_front()
                    .expect("no more scripted replies")
            },
            program_files.map(std::ffi::OsStr::new),
            |_path: &std::path::Path| file_exists,
        );
        (got, programs.into_inner().unwrap())
    }

    fn install_path() -> std::path::PathBuf {
        std::path::Path::new("C:\\Program Files")
            .join("GitHub CLI")
            .join("gh.exe")
    }

    #[test]
    fn gh_found_on_path_is_not_retried() {
        let (got, programs) = fallback_run(vec![reply("out")], Some("C:\\Program Files"), true);
        assert_eq!(got, reply("out"));
        assert_eq!(programs, [std::path::PathBuf::from("gh")]);
    }

    #[test]
    fn gh_missing_on_path_with_the_install_present_returns_the_retry() {
        let (got, programs) = fallback_run(
            vec![Err(GithubStatus::GhMissing), reply("from install")],
            Some("C:\\Program Files"),
            true,
        );
        assert_eq!(got, reply("from install"));
        assert_eq!(programs, [std::path::PathBuf::from("gh"), install_path()]);
    }

    #[test]
    fn gh_missing_everywhere_is_gh_missing() {
        for (program_files, file_exists) in [(Some("C:\\Program Files"), false), (None, true)] {
            let (got, programs) = fallback_run(
                vec![Err(GithubStatus::GhMissing)],
                program_files,
                file_exists,
            );
            assert_eq!(got, Err(GithubStatus::GhMissing));
            assert_eq!(programs, [std::path::PathBuf::from("gh")]);
        }
    }

    #[test]
    fn a_first_error_other_than_gh_missing_is_returned_as_is() {
        for status in [GithubStatus::SignedOut, GithubStatus::Error] {
            let (got, programs) = fallback_run(vec![Err(status)], Some("C:\\Program Files"), true);
            assert_eq!(got, Err(status));
            assert_eq!(programs, [std::path::PathBuf::from("gh")]);
        }
    }

    #[test]
    fn a_failing_retry_returns_the_retry_error() {
        let (got, _) = fallback_run(
            vec![Err(GithubStatus::GhMissing), Err(GithubStatus::SignedOut)],
            Some("C:\\Program Files"),
            true,
        );
        assert_eq!(got, Err(GithubStatus::SignedOut));
    }

    const EMPTY: &str =
        r#"{"data":{"prs":{"issueCount":0,"nodes":[]},"issues":{"issueCount":0,"nodes":[]}}}"#;

    fn reply(stdout: &str) -> Reply {
        Ok(stdout.to_string())
    }

    /// A `Gh` over a fake runner serving `replies` in order; records each call.
    fn fake(replies: Vec<Reply>) -> (Gh<impl Fn(&[String]) -> Reply>, Calls) {
        let queue = Mutex::new(VecDeque::from(replies));
        let calls: Calls = Arc::default();
        let seen = Arc::clone(&calls);
        let gh = Gh::new(move |args: &[String]| {
            seen.lock().unwrap().push(args.to_vec());
            queue
                .lock()
                .unwrap()
                .pop_front()
                .expect("no more scripted replies")
        });
        (gh, calls)
    }

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn valid_login_accepts_github_logins_only() {
        for ok in ["a", "octo-cat", "Octo123", &"x".repeat(39)] {
            assert!(valid_login(ok), "{ok:?} should be valid");
        }
        for bad in ["", &"x".repeat(40), "octo cat", "octo;cat", "öcto", "-x\n"] {
            assert!(!valid_login(bad), "{bad:?} should be invalid");
        }
    }

    // Enterprise managed users are `name_shortcode`.
    #[test]
    fn valid_login_accepts_one_underscore_before_a_short_code() {
        let longest = format!("{}_corp", "x".repeat(34));
        for ok in ["mona_octo", "mona-lisa_octo2", "octo_admin", &longest] {
            assert!(valid_login(ok), "{ok:?} should be valid");
        }
        let too_long = format!("{}_corp", "x".repeat(35));
        for bad in [
            "_",
            "_octo",
            "mona_",
            "mona__octo",
            "a_b_c",
            "mona_oc-to",
            "mona_octo cat",
            &too_long,
        ] {
            assert!(!valid_login(bad), "{bad:?} should be invalid");
        }
    }

    #[test]
    fn login_is_read_with_gh_api_user() {
        assert_eq!(login_args(), strings(&["api", "user", "--jq", ".login"]));
    }

    #[test]
    fn searches_are_passed_as_graphql_variables() {
        assert_eq!(
            snapshot_args("octo-cat"),
            strings(&[
                "api",
                "graphql",
                "-f",
                &format!("query={QUERY}"),
                "-f",
                "prQuery=is:pr is:open author:octo-cat archived:false sort:updated-desc",
                "-f",
                "issueQuery=is:issue is:open label:in-progress involves:octo-cat archived:false sort:updated-desc",
            ])
        );
        assert!(QUERY.contains("search(query:$prQuery"));
        assert!(QUERY.contains("search(query:$issueQuery"));
    }

    #[test]
    fn reads_the_login_once_then_searches_with_it() {
        let (gh, calls) = fake(vec![reply("octo-cat\n"), reply(EMPTY), reply(EMPTY)]);
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(
            *calls.lock().unwrap(),
            [
                login_args(),
                snapshot_args("octo-cat"),
                snapshot_args("octo-cat")
            ]
        );
    }

    fn empty_for(viewer: &str) -> String {
        format!(
            r#"{{"data":{{"viewer":{{"login":"{viewer}"}},"prs":{{"issueCount":0,"nodes":[]}},"issues":{{"issueCount":0,"nodes":[]}}}}}}"#
        )
    }

    #[test]
    fn the_search_asks_for_the_signed_in_login() {
        assert!(QUERY.contains("viewer{login}"));
    }

    #[test]
    fn both_searches_ask_how_many_there_are_and_list_fifty() {
        for alias in [
            "prs:search(query:$prQuery",
            "issues:search(query:$issueQuery",
        ] {
            let (_, search) = QUERY.split_once(alias).expect(alias);
            assert!(
                search.starts_with(",type:ISSUE,first:50){issueCount nodes{"),
                "{alias}: {search}"
            );
        }
    }

    #[test]
    fn a_matching_viewer_costs_no_extra_run() {
        let (gh, calls) = fake(vec![
            reply("octo-cat"),
            reply(&empty_for("octo-cat")),
            reply(&empty_for("octo-cat")),
        ]);
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(
            *calls.lock().unwrap(),
            [
                login_args(),
                snapshot_args("octo-cat"),
                snapshot_args("octo-cat")
            ]
        );
    }

    #[test]
    fn a_switched_account_is_searched_again_at_once_and_remembered() {
        let (gh, calls) = fake(vec![
            reply("old-acct"),
            reply(&empty_for("new-acct")),
            reply(&empty_for("new-acct")),
            reply(&empty_for("new-acct")),
        ]);
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(
            *calls.lock().unwrap(),
            [
                login_args(),
                snapshot_args("old-acct"),
                snapshot_args("new-acct"),
                snapshot_args("new-acct"),
            ]
        );
    }

    #[test]
    fn a_switch_after_the_login_was_cached_is_followed_in_that_refresh() {
        let (gh, calls) = fake(vec![
            reply("old-acct"),
            reply(&empty_for("old-acct")),
            reply(&empty_for("new-acct")),
            reply(&empty_for("new-acct")),
        ]);
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(
            *calls.lock().unwrap(),
            [
                login_args(),
                snapshot_args("old-acct"),
                snapshot_args("old-acct"),
                snapshot_args("new-acct"),
            ]
        );
    }

    #[test]
    fn an_invalid_viewer_is_ignored() {
        let (gh, calls) = fake(vec![reply("octo-cat"), reply(&empty_for("bad;login"))]);
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(
            *calls.lock().unwrap(),
            [login_args(), snapshot_args("octo-cat")]
        );
    }

    #[test]
    fn a_failed_login_is_its_status_and_is_retried_next_time() {
        let (gh, calls) = fake(vec![
            Err(GithubStatus::SignedOut),
            reply("octo-cat"),
            reply(EMPTY),
        ]);
        assert_eq!(gh.fetch(), Err(GithubStatus::SignedOut));
        assert_eq!(gh.fetch(), Ok(Lists::default()));
        assert_eq!(
            *calls.lock().unwrap(),
            [login_args(), login_args(), snapshot_args("octo-cat")]
        );
    }

    #[test]
    fn an_invalid_login_is_an_error_and_is_never_searched() {
        let (gh, calls) = fake(vec![reply("octo cat; rm -rf\n")]);
        assert_eq!(gh.fetch(), Err(GithubStatus::Error));
        assert_eq!(*calls.lock().unwrap(), [login_args()]);
    }

    #[test]
    fn a_failed_search_is_its_status_and_an_unparsable_one_is_an_error() {
        let (gh, _calls) = fake(vec![
            reply("octo-cat"),
            Err(GithubStatus::SignedOut),
            reply("not json"),
        ]);
        assert_eq!(gh.fetch(), Err(GithubStatus::SignedOut));
        assert_eq!(gh.fetch(), Err(GithubStatus::Error));
    }

    #[test]
    fn a_missing_program_is_gh_missing() {
        assert_eq!(
            run(
                "edge-deck-test-no-such-program",
                &[],
                Duration::from_secs(5)
            ),
            Err(GithubStatus::GhMissing.into())
        );
    }

    /// Run `script` as a stand-in for `gh`; the gh arguments are `$1`, `$2`, …
    #[cfg(unix)]
    fn sh(script: &str, args: &[String], timeout: Duration) -> Reply {
        let mut all = strings(&["-c", script, "gh"]);
        all.extend_from_slice(args);
        run("sh", &all, timeout).map_err(|f| f.status)
    }

    // Something `gh` started outlives it and keeps a pipe open.
    #[cfg(unix)]
    #[test]
    fn a_pipe_held_open_after_exit_does_not_outlast_the_timeout() {
        for (script, want) in [
            ("sleep 6 & echo octo", GithubStatus::Error),
            // Only the exit code is left to go by.
            ("sleep 6 & exit 4", GithubStatus::SignedOut),
        ] {
            let started = Instant::now();
            assert_eq!(sh(script, &[], Duration::from_millis(500)), Err(want));
            let took = started.elapsed();
            assert!(took < Duration::from_secs(3), "{script}: took {took:?}");
        }
    }

    // Only the pipe the result is read from is waited for.
    #[cfg(unix)]
    #[test]
    fn a_success_does_not_wait_for_a_held_stderr() {
        let started = Instant::now();
        let got = sh(
            "sleep 6 >/dev/null & echo octo",
            &[],
            Duration::from_secs(5),
        );
        assert_eq!(got, reply("octo\n"));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    // What the real `gh api graphql` does with data plus errors: the body on
    // stdout, the message on stderr, exit 1.
    #[cfg(unix)]
    #[test]
    fn a_partial_answer_keeps_what_was_read() {
        let script = r#"if [ "$2" = user ]; then echo octo; exit 0; fi
echo '{"data":{"viewer":{"login":"octo"},"prs":{"issueCount":1,"nodes":[{"number":1,"title":"t","url":"u","isDraft":false,"repository":{"nameWithOwner":"octo/w"},"commits":{"nodes":[null]}}]},"issues":{"issueCount":1,"nodes":[null]}},"errors":[{"type":"FORBIDDEN","message":"Resource protected by organization SAML enforcement."}]}'
echo 'gh: Resource protected by organization SAML enforcement.' >&2
exit 1"#;
        let lists = Gh::new(move |args: &[String]| {
            let mut all = strings(&["-c", script, "gh"]);
            all.extend_from_slice(args);
            run("sh", &all, Duration::from_secs(5))
        })
        .fetch()
        .expect("what arrived is kept");
        assert_eq!((lists.prs.len(), lists.issues.len()), (1, 0));
    }

    const PARTIAL: &str = r#"{"data":{"prs":{"issueCount":0,"nodes":[]},"issues":{"issueCount":0,"nodes":[]}},"errors":[{"message":"boom"}]}"#;

    fn failed(status: GithubStatus, stdout: &str) -> Result<String, Failure> {
        Err(Failure {
            status,
            stdout: stdout.to_string(),
        })
    }

    #[test]
    fn a_failed_search_is_used_only_when_it_is_a_partial_answer() {
        for (status, stdout, want) in [
            (GithubStatus::Error, PARTIAL, Ok(true)),
            (GithubStatus::Error, EMPTY, Err(GithubStatus::Error)),
            (GithubStatus::Error, "", Err(GithubStatus::Error)),
            (
                GithubStatus::SignedOut,
                PARTIAL,
                Err(GithubStatus::SignedOut),
            ),
        ] {
            let gh = Gh::new(|args: &[String]| {
                if args == login_args() {
                    Ok("octo".to_string())
                } else {
                    failed(status, stdout)
                }
            });
            assert_eq!(gh.fetch().map(|l| l.partial), want, "{status:?} {stdout}");
        }
    }

    #[test]
    fn a_failed_login_run_is_never_read_as_data() {
        let gh = Gh::new(|_: &[String]| failed(GithubStatus::Error, "octo"));
        assert_eq!(gh.fetch(), Err(GithubStatus::Error));
    }

    #[cfg(windows)]
    fn cmd(script: &str, timeout: Duration) -> Reply {
        run("cmd", &strings(&["/C", script]), timeout).map_err(|f| f.status)
    }

    #[cfg(windows)]
    #[test]
    fn success_returns_stdout_even_when_it_outgrows_a_pipe_buffer() {
        assert_eq!(
            cmd("echo octo", Duration::from_secs(10)).map(|s| s.trim().to_string()),
            Ok("octo".to_string())
        );
        let long = cmd(
            "for /L %i in (1,1,3000) do @echo line%i",
            Duration::from_secs(10),
        )
        .expect("the loop succeeds");
        assert_eq!(long.lines().count(), 3000);
        assert_eq!(long.lines().last(), Some("line3000"));
    }

    #[cfg(windows)]
    #[test]
    fn a_failed_run_is_classified_by_exit_code() {
        assert_eq!(
            cmd("exit 4", Duration::from_secs(10)),
            Err(GithubStatus::SignedOut)
        );
        assert_eq!(
            cmd("exit 1", Duration::from_secs(10)),
            Err(GithubStatus::Error)
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_run_past_the_timeout_is_killed_and_is_an_error() {
        let started = Instant::now();
        assert_eq!(
            cmd("ping -n 30 127.0.0.1", Duration::from_millis(300)),
            Err(GithubStatus::Error)
        );
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn the_roster_runner_passes_args_through_and_returns_stdout_bytes() {
        let seen: Calls = Arc::default();
        let calls = Arc::clone(&seen);
        let mut runner = roster_runner(move |args: &[String]| {
            calls.lock().unwrap().push(args.to_vec());
            Ok("[]".to_string())
        });
        let args = strings(&["api", "repos/octo/widgets/issues/1/comments"]);
        assert_eq!(runner(&args).expect("stdout"), b"[]".to_vec());
        assert_eq!(*seen.lock().unwrap(), [args]);
    }

    #[test]
    fn the_roster_says_signed_out_when_the_token_is_refused() {
        let mut runner = roster_runner(|_: &[String]| {
            Err(classify_failure(
                false,
                Some(1),
                "gh: Bad credentials (HTTP 401)",
            ))
        });
        let err = runner(&strings(&["api"])).expect_err("a failure");
        assert_eq!(err.to_string(), "signed out");
    }

    #[test]
    fn the_roster_runner_says_why_gh_failed_in_a_few_words() {
        for (status, reason) in [
            (GithubStatus::GhMissing, "not installed"),
            (GithubStatus::SignedOut, "signed out"),
            (GithubStatus::Error, "the request failed"),
        ] {
            let mut runner = roster_runner(move |_: &[String]| Err(status));
            let err = runner(&strings(&["api"])).expect_err("a failure");
            assert_eq!(err.to_string(), reason, "{status:?}");
        }
    }
}
