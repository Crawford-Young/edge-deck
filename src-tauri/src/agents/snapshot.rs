//! The pure mapping from edge-deck's store to the Code setup's snapshot:
//! strate-core's live views in, one camelCase document out.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde::Serialize;
use strate_core::cloud;
use strate_core::store::Store;
use strate_core::store::views::{
    self, AgentState, CloudRoster, GraphAgent, LiveGraph, NeedsYou, Tab,
};

use crate::focus::SessionKind;

/// The label of a wait with no session to name it by.
const UNKNOWN: &str = "unknown session";

/// What a blocked cloud session waits for: the roster says no more.
const CLOUD_WAIT: &str = "blocked in the cloud";

/// Everything the Code setup's graph, needs-you panel and header show.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    /// One island per live root session, oldest root first.
    pub graphs: Vec<Island>,
    /// Every wait on the user, local and cloud, longest first.
    pub needs_you: Vec<Wait>,
    /// This PC's sessions only, but `needYou` counts every wait.
    pub header: Header,
    /// The cloud company, apart from this PC's sessions.
    pub cloud: Cloud,
}

/// One live root session's tree: its running agents and its finished workers
/// (`done`), each under the agent that dispatched it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Island {
    pub session_id: String,
    pub started_at_ms: Option<i64>,
    pub session_cost_usd: Option<f64>,
    pub agents: Vec<Agent>,
    pub edges: Vec<Edge>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: i64,
    pub parent: Option<i64>,
    /// orchestrator | subagent | teammate.
    pub kind: String,
    pub role: Option<String>,
    pub charge_key: Option<String>,
    pub name: Option<String>,
    pub state: AgentState,
    pub cost_usd: Option<f64>,
    pub context_pct: Option<f64>,
    /// Steps from the island's root orchestrator, which is 0.
    pub depth: u32,
    pub focus: Option<Focus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    pub parent: i64,
    pub child: i64,
    pub kind: String,
}

/// One wait on the user.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Wait {
    /// The waiting agent's role or name, else its session's name.
    pub label: String,
    pub waiting_for: Option<String>,
    pub since_ms: Option<i64>,
    /// Always `None` on a cloud wait.
    pub focus: Option<Focus>,
    pub source: WaitSource,
    /// A cloud wait's claude.ai page; `None` on a local wait.
    pub url: Option<String>,
}

/// Where a wait comes from: this PC's sessions or the cloud roster.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WaitSource {
    Local,
    Cloud,
}

/// The cloud company as its roster last told it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cloud {
    pub status: RosterStatus,
    /// Why the last read failed; `None` unless `unavailable`.
    pub reason: Option<String>,
    /// The last good roster's `written_at`; `None` before one.
    pub written_at_ms: Option<i64>,
    /// Sessions neither completed nor failed, across every island.
    pub live_cloud: usize,
    /// One per top-level session, first seen first (roster order among
    /// those seen together), finished trees too.
    pub islands: Vec<CloudIsland>,
}

/// How the roster stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RosterStatus {
    /// Read, and written within strate-core's `STALE_AFTER`.
    Ok,
    /// Read, but written `STALE_AFTER` ago or more; still drawn.
    Stale,
    /// The last read failed; the last good roster (if any) is still drawn.
    Unavailable,
    /// Never read: the first read has not landed, or the lane is off.
    Off,
}

/// One top-level cloud session and every session under it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudIsland {
    /// The top-level session's id.
    pub session_id: String,
    pub nodes: Vec<CloudNode>,
    pub edges: Vec<CloudEdge>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudNode {
    /// Stable across roster rewrites and never reused (strate-core's
    /// negated row id).
    pub id: i64,
    pub title: String,
    pub status: CloudStatus,
    pub model: Option<String>,
    /// Its claude.ai/code page; `None` when the roster gives none.
    pub url: Option<String>,
    /// Steps from the island's top-level session, which is 0.
    pub depth: u32,
}

/// A cloud session's status, as claude.ai buckets it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CloudStatus {
    Working,
    Blocked,
    ReviewReady,
    Completed,
    Failed,
}

impl From<cloud::Status> for CloudStatus {
    fn from(status: cloud::Status) -> Self {
        match status {
            cloud::Status::Working => CloudStatus::Working,
            cloud::Status::Blocked => CloudStatus::Blocked,
            cloud::Status::ReviewReady => CloudStatus::ReviewReady,
            cloud::Status::Completed => CloudStatus::Completed,
            cloud::Status::Failed => CloudStatus::Failed,
        }
    }
}

/// A parent session directing a child.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudEdge {
    pub parent: i64,
    pub child: i64,
}

/// The oldest live root's start and $, plus totals.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub started_at_ms: Option<i64>,
    pub session_cost_usd: Option<f64>,
    /// Today's spend; 0 with none.
    pub today_usd: f64,
    /// Agents working or needing you, across every island; never a finished one.
    pub live_agents: usize,
    /// The number of waits in `needsYou`.
    pub need_you: usize,
}

/// The arguments of the `focus_terminal` command for the session whose
/// terminal an agent runs in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Focus {
    /// The session's process id; 0 with none.
    pub pid: u32,
    pub session_id: String,
    /// `background` when the session has no pid.
    pub kind: SessionKind,
    /// The session orchestrator's name as strate-core gives it; strate-core
    /// exposes no ai-title.
    pub title: String,
}

/// Longest wait first: a smaller `sinceMs` first, a wait with none last.
pub fn wait_order(a: Option<i64>, b: Option<i64>) -> Ordering {
    match (a, b) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

/// One long-lived reader on the store at `db`, opened on first use and kept
/// so strate-core's prepared statements stay cached between reads.
pub struct Reader {
    db: PathBuf,
    conn: Mutex<Option<Connection>>,
    started: Instant,
    was_live: AtomicBool,
}

/// A log line for #16's timed probe each time the live-agent count crosses
/// between zero and more than zero, stamped with the time since the reader
/// was made. Stale rows from the last run, their removal at strate-core's
/// baseline (the second good registry poll) and the poll that brings them back
/// each show as one line.
pub fn live_change_line(
    was_live: &mut bool,
    live_agents: usize,
    since: Duration,
) -> Option<String> {
    let live = live_agents > 0;
    if live == *was_live {
        return None;
    }
    *was_live = live;
    Some(format!(
        "edge-deck: live agents now {live_agents}, {} ms after start",
        since.as_millis()
    ))
}

impl Reader {
    pub fn new(db: PathBuf) -> Self {
        Self {
            db,
            conn: Mutex::new(None),
            started: Instant::now(),
            was_live: AtomicBool::new(false),
        }
    }

    /// Reads the store's [`snapshot`]. A store that is missing or unreadable
    /// is an error message; the next read opens it afresh.
    pub fn read(&self, now_ms: i64) -> Result<Snapshot, String> {
        let mut slot = self.conn.lock().unwrap_or_else(PoisonError::into_inner);
        if slot.is_none() {
            let conn = Store::open_reader(&self.db)
                .map_err(|e| format!("the Code store did not open: {e}"))?;
            *slot = Some(conn);
        }
        let conn = slot.as_ref().expect("the reader was just opened");
        let snap = snapshot(conn, now_ms).map_err(|e| {
            *slot = None;
            format!("the Code store did not read: {e}")
        })?;
        // Reads hold the slot lock above, so this load and store never race.
        let mut was_live = self.was_live.load(AtomicOrdering::Relaxed);
        let line = live_change_line(
            &mut was_live,
            snap.header.live_agents,
            self.started.elapsed(),
        );
        self.was_live.store(was_live, AtomicOrdering::Relaxed);
        if let Some(line) = line {
            eprintln!("{line}");
        }
        Ok(snap)
    }
}

/// The snapshot of the store on `conn`, with today's spend for the local
/// day `now_ms` falls on.
pub fn snapshot(conn: &Connection, now_ms: i64) -> strate_core::store::Result<Snapshot> {
    let tabs = views::tabs(conn)?;
    let mut graphs = Vec::new();
    for tab in tabs
        .iter()
        .filter(|t| !t.cloud && t.live && t.director.is_none())
    {
        if let Some(mut graph) = views::live_graph_with_done(conn, tab.id)? {
            drop_cloud_launches(&mut graph);
            graphs.push(graph);
        }
    }
    graphs.sort_by(|a, b| {
        wait_order(a.started_at_ms, b.started_at_ms).then_with(|| a.session_id.cmp(&b.session_id))
    });
    let focus = focus_by_session(&tabs, &graphs);
    let mut trees = Vec::new();
    for tab in tabs.iter().filter(|t| t.cloud) {
        if let Some(tree) = views::live_graph(conn, tab.id)? {
            trees.push((tab.id.unsigned_abs(), tree));
        }
    }
    trees.sort_by_key(|(order, _)| *order);
    let trees: Vec<LiveGraph> = trees.into_iter().map(|(_, tree)| tree).collect();
    let mut waits = views::needs_you(conn)?;
    waits.sort_by(|a, b| wait_order(a.since_ms, b.since_ms));
    let needs_you: Vec<Wait> = waits
        .iter()
        .map(|w| {
            if w.source == "cloud" {
                cloud_wait(w, &trees)
            } else {
                wait(w, &graphs, &focus)
            }
        })
        .collect();
    let graphs: Vec<Island> = graphs.iter().map(|g| island(g, &focus)).collect();
    let live_agents = graphs
        .iter()
        .flat_map(|g| &g.agents)
        .filter(|a| matches!(a.state, AgentState::Working | AgentState::NeedsYou))
        .count();
    let today_usd = views::spend_today(conn, now_ms)?.cost_usd.unwrap_or(0.0);
    let oldest = graphs.first();
    let header = Header {
        started_at_ms: oldest.and_then(|g| g.started_at_ms),
        session_cost_usd: oldest.and_then(|g| g.session_cost_usd),
        today_usd,
        live_agents,
        need_you: needs_you.len(),
    };
    Ok(Snapshot {
        graphs,
        needs_you,
        header,
        cloud: cloud_side(views::cloud_roster(conn)?.as_ref(), &trees, now_ms),
    })
}

/// Takes the `claude --cloud` launches strate-core draws under their launcher,
/// each a leaf, out of a local tab's graph.
fn drop_cloud_launches(graph: &mut LiveGraph) {
    let launched: Vec<i64> = graph
        .agents
        .iter()
        .filter(|a| a.cloud.is_some())
        .map(|a| a.id)
        .collect();
    graph.agents.retain(|a| !launched.contains(&a.id));
    graph.edges.retain(|e| !launched.contains(&e.child));
}

/// The cloud side: the roster's standing at `now_ms` and its trees.
fn cloud_side(roster: Option<&CloudRoster>, trees: &[LiveGraph], now_ms: i64) -> Cloud {
    let (status, reason) = match roster {
        None => (RosterStatus::Off, None),
        Some(r) if r.error.is_some() => (RosterStatus::Unavailable, r.error.clone()),
        Some(r) if r.stale(now_ms) => (RosterStatus::Stale, None),
        Some(_) => (RosterStatus::Ok, None),
    };
    let islands: Vec<CloudIsland> = trees.iter().map(cloud_island).collect();
    let live_cloud = islands
        .iter()
        .flat_map(|i| &i.nodes)
        .filter(|n| !matches!(n.status, CloudStatus::Completed | CloudStatus::Failed))
        .count();
    Cloud {
        status,
        reason,
        written_at_ms: roster.and_then(|r| r.written_at_ms),
        live_cloud,
        islands,
    }
}

fn cloud_island(tree: &LiveGraph) -> CloudIsland {
    let parents: HashMap<i64, Option<i64>> = tree.agents.iter().map(|a| (a.id, a.parent)).collect();
    CloudIsland {
        session_id: tree.session_id.clone(),
        nodes: tree
            .agents
            .iter()
            .filter_map(|a| {
                let roster = a.cloud.as_ref()?;
                Some(CloudNode {
                    id: a.id,
                    title: a.name.clone().unwrap_or_else(|| a.session_id.clone()),
                    // A session with no status is one the roster does not list.
                    status: roster.status?.into(),
                    model: a.model.clone(),
                    url: roster.url.clone(),
                    depth: depth(a.id, &parents),
                })
            })
            .collect(),
        edges: tree
            .edges
            .iter()
            .map(|e| CloudEdge {
                parent: e.parent,
                child: e.child,
            })
            .collect(),
    }
}

/// A blocked cloud session's wait, named by its title, opening its page.
fn cloud_wait(row: &NeedsYou, trees: &[LiveGraph]) -> Wait {
    let session = row.session_id.as_deref().and_then(|s| {
        trees
            .iter()
            .flat_map(|t| &t.agents)
            .find(|a| a.session_id == s)
    });
    Wait {
        label: session
            .and_then(|a| a.name.clone())
            .or_else(|| row.session_id.clone())
            .unwrap_or_else(|| UNKNOWN.to_owned()),
        waiting_for: Some(CLOUD_WAIT.to_owned()),
        since_ms: row.since_ms,
        focus: None,
        source: WaitSource::Cloud,
        url: session
            .and_then(|a| a.cloud.as_ref())
            .and_then(|c| c.url.clone()),
    }
}

/// Each drawn session's terminal: its tab's pid and kind (a background
/// session by its bg id), titled by its orchestrator's name, else the
/// tab's name.
fn focus_by_session(tabs: &[Tab], graphs: &[LiveGraph]) -> HashMap<String, Focus> {
    // A session outside every live graph (a parked background job) has no
    // graph agent, so it falls back to the tab's name.
    let names: HashMap<String, String> = graphs
        .iter()
        .flat_map(|g| &g.agents)
        .filter(|a| a.agent_id.is_none())
        .filter_map(|a| Some((a.session_id.clone(), a.name.clone()?)))
        .collect();
    tabs.iter()
        .filter(|tab| !tab.cloud)
        .filter_map(|tab| {
            let session = tab.session_id.as_deref()?;
            let pid = tab.pid.and_then(|p| u32::try_from(p).ok());
            // The registry's kind decides; with none, a pid means interactive.
            let background = tab
                .kind
                .as_deref()
                .map_or(pid.is_none(), |kind| kind == "background");
            // `claude attach` takes a background job's short id, not its
            // session id.
            let attach = tab.bg_id.as_deref().filter(|_| background);
            let focus = Focus {
                pid: pid.unwrap_or(0),
                session_id: attach.unwrap_or(session).to_owned(),
                kind: if background {
                    SessionKind::Background
                } else {
                    SessionKind::Interactive
                },
                title: names.get(session).unwrap_or(&tab.name).clone(),
            };
            Some((session.to_owned(), focus))
        })
        .collect()
}

fn island(graph: &LiveGraph, focus: &HashMap<String, Focus>) -> Island {
    let parents: HashMap<i64, Option<i64>> =
        graph.agents.iter().map(|a| (a.id, a.parent)).collect();
    Island {
        session_id: graph.session_id.clone(),
        started_at_ms: graph.started_at_ms,
        session_cost_usd: graph.session_cost_usd,
        agents: graph
            .agents
            .iter()
            .map(|a| agent(a, depth(a.id, &parents), focus))
            .collect(),
        edges: graph
            .edges
            .iter()
            .map(|e| Edge {
                parent: e.parent,
                child: e.child,
                kind: e.kind.clone(),
            })
            .collect(),
    }
}

fn agent(a: &GraphAgent, depth: u32, focus: &HashMap<String, Focus>) -> Agent {
    Agent {
        id: a.id,
        parent: a.parent,
        kind: a.kind.clone(),
        role: a.role.clone(),
        charge_key: a.charge_key.clone(),
        name: a.name.clone(),
        state: a.state,
        cost_usd: a.cost_usd,
        context_pct: a.context_pct,
        depth,
        focus: focus.get(&a.session_id).cloned(),
    }
}

/// Steps up `parents` from `id` to the island's root; a cycle stops after
/// one lap.
fn depth(id: i64, parents: &HashMap<i64, Option<i64>>) -> u32 {
    let mut steps = 0;
    let mut at = id;
    while let Some(Some(parent)) = parents.get(&at) {
        steps += 1;
        if steps as usize > parents.len() {
            break;
        }
        at = *parent;
    }
    steps
}

fn wait(row: &NeedsYou, graphs: &[LiveGraph], focus: &HashMap<String, Focus>) -> Wait {
    let session = row.session_id.as_deref();
    let mut focus = session.and_then(|s| focus.get(s)).cloned();
    // `claude attach` takes a parked job's short id, not its session id.
    if let (Some(f), Some(bg)) = (focus.as_mut(), row.bg_id.as_ref()) {
        f.session_id.clone_from(bg);
    }
    let waiting = session.and_then(|s| {
        graphs
            .iter()
            .flat_map(|g| &g.agents)
            .find(|a| a.session_id == s && a.agent_id == row.agent_id)
    });
    let label = waiting
        .and_then(|a| a.role.clone().or_else(|| a.name.clone()))
        .or_else(|| focus.as_ref().map(|f| f.title.clone()))
        .or_else(|| row.session_id.clone())
        .unwrap_or_else(|| UNKNOWN.to_owned());
    Wait {
        label,
        // A parked background session has no reason in the registry; say where it is.
        waiting_for: row.waiting_for.clone().or_else(|| {
            row.bg_id
                .as_ref()
                .map(|_| "blocked in the background".to_owned())
        }),
        since_ms: row.since_ms,
        focus,
        source: WaitSource::Local,
        url: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_change_line_logs_each_crossing_between_none_and_some() {
        let mut was_live = false;
        let ms = Duration::from_millis;
        assert_eq!(
            live_change_line(&mut was_live, 0, ms(10)),
            None,
            "starts at none"
        );
        assert_eq!(
            live_change_line(&mut was_live, 3, ms(40)).as_deref(),
            Some("edge-deck: live agents now 3, 40 ms after start"),
            "stale rows from the last run"
        );
        assert_eq!(
            live_change_line(&mut was_live, 5, ms(900)),
            None,
            "still some"
        );
        assert_eq!(
            live_change_line(&mut was_live, 0, ms(1_200)).as_deref(),
            Some("edge-deck: live agents now 0, 1200 ms after start"),
            "the baseline marks them gone"
        );
        assert_eq!(
            live_change_line(&mut was_live, 2, ms(64_000)).as_deref(),
            Some("edge-deck: live agents now 2, 64000 ms after start"),
            "a later poll brings them back"
        );
    }
}
