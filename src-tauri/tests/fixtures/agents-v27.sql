-- An edge-deck agents store as strate-core c1247ba4 (user_version 27) wrote it,
-- the pin before the one that adds migrations 0028 to 0030.
--
-- Made once by a throwaway crate, outside this repo, that depended on strate-core
-- at that rev, fed synthetic records through the public `Store` API
-- (`open_in(.., "UTC")`, `ingest`, `ingest_graph`, `apply_registry`,
-- `apply_hook`, `gh_replace`, `cloud_replace`) and dumped the result: the schema
-- without its comments, then each table's rows, then its indexes and views.
-- Every value is made up. Do not edit it by hand, and do not regenerate it with
-- a newer pin: it stands for a store that is already out there.
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    project_dir TEXT,
    path TEXT,
    stub INTEGER NOT NULL DEFAULT 0 CHECK (stub IN (0, 1)),
    cost_usd REAL,
    run_ms INTEGER
, process_root TEXT, started_at TEXT, unpriced INTEGER, active_ms INTEGER, wait_ms INTEGER, agent_ms INTEGER) STRICT;
CREATE TABLE agents (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    agent_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('orchestrator', 'subagent', 'teammate')),
    path TEXT,
    agent_type TEXT,
    description TEXT,
    spawn_depth INTEGER,
    team_name TEXT,
    unresolved TEXT,
    model TEXT,
    effort TEXT,
    cwd TEXT,
    git_branch TEXT,
    version TEXT,
    name TEXT,
    cost_usd REAL,
    run_ms INTEGER,
    wait_ms INTEGER, unpriced INTEGER, context_tokens INTEGER, context_pct REAL, hook_state TEXT
    CHECK (hook_state IN ('running', 'needs_you', 'idle', 'done')), hook_waiting_for TEXT, hook_at_ms INTEGER, outcome TEXT
    CHECK (outcome IN ('completed', 'failed', 'killed', 'blocked')), followups INTEGER, context_peak_pct REAL, role TEXT, name_charge INTEGER REFERENCES charges (id), own_charge INTEGER REFERENCES charges (id), own_charge_source TEXT
    CHECK (own_charge_source IN ('branch', 'name')), finished INTEGER CHECK (finished IN (0, 1)), dispatch_result TEXT
    CHECK (dispatch_result IN ('answered', 'async_launched')),
    CHECK ((kind = 'orchestrator') = (agent_id IS NULL))
) STRICT;
CREATE TABLE offsets (
    path TEXT PRIMARY KEY,
    byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
    volume INTEGER NOT NULL,
    file_index TEXT NOT NULL
, check_hash INTEGER) STRICT;
CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    agent_id TEXT,
    type TEXT,
    subtype TEXT,
    uuid TEXT,
    parent_uuid TEXT,
    request_id TEXT,
    timestamp TEXT,
    file TEXT NOT NULL,
    byte_offset INTEGER NOT NULL,
    raw TEXT NOT NULL
, cwd TEXT, git_branch TEXT, custom_title TEXT, request_key TEXT, model TEXT, usage TEXT, output_tokens INTEGER, cost_usd REAL, tool_uses TEXT, tool_results TEXT, prompt INTEGER, notification_task TEXT, notification_status TEXT, message_to TEXT, api_error TEXT, sent_msg_id TEXT, peer_msg_id TEXT, peer_name TEXT, peer_message INTEGER CHECK (peer_message >= 1)) STRICT;
CREATE TABLE github_links (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    pr_number INTEGER,
    pr_url TEXT NOT NULL,
    pr_repository TEXT,
    linked_at TEXT,
    UNIQUE (session_id, pr_url)
) STRICT;
CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;
CREATE TABLE registry (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    session_id TEXT,
    pid INTEGER,
    bg_id TEXT,
    name TEXT,
    cwd TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    status TEXT,
    waiting_for TEXT,
    state TEXT,
    first_seen_ms INTEGER NOT NULL,
    last_seen_ms INTEGER NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1))
, waiting_since_ms INTEGER) STRICT;
CREATE TABLE gh_repos (
    slug TEXT PRIMARY KEY,
    owner TEXT,
    name TEXT,
    fetched_at INTEGER,
    error TEXT
) STRICT;
CREATE TABLE gh_issues (
    repo TEXT NOT NULL REFERENCES gh_repos (slug),
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    closed_at TEXT,
    parent INTEGER,
    sub_total INTEGER NOT NULL,
    sub_completed INTEGER NOT NULL, state_reason TEXT, reopened INTEGER,
    PRIMARY KEY (repo, number)
) STRICT;
CREATE TABLE gh_prs (
    repo TEXT NOT NULL REFERENCES gh_repos (slug),
    issue INTEGER NOT NULL,
    number INTEGER NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    merged_at TEXT,
    url TEXT NOT NULL, head_ref TEXT,
    PRIMARY KEY (repo, issue, number)
) STRICT;
CREATE TABLE audit_cells (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    agent_id TEXT,
    day TEXT,
    wall_ms INTEGER NOT NULL,
    active_ms INTEGER NOT NULL,
    wait_ms INTEGER NOT NULL,
    cost_usd REAL,
    unpriced INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_write_tokens INTEGER NOT NULL,
    model TEXT
, ask_ms INTEGER NOT NULL DEFAULT 0, peer_messages INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE gh_reverts (
    repo TEXT NOT NULL REFERENCES gh_repos (slug),
    number INTEGER NOT NULL,
    reverted INTEGER,
    merged_at TEXT NOT NULL,
    PRIMARY KEY (repo, number)
) STRICT;
CREATE TABLE permission_waits (
    id INTEGER PRIMARY KEY,
    agent INTEGER NOT NULL REFERENCES agents (id),
    tool_name TEXT,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER CHECK (end_ms >= start_ms)
) STRICT;
CREATE TABLE charges (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('repo', 'epic', 'issue', 'pr', 'topic')),
    repo TEXT,
    number INTEGER,
    topic TEXT
) STRICT;
CREATE TABLE launches (
    id INTEGER PRIMARY KEY,
    agent INTEGER NOT NULL REFERENCES agents (id),
    tool_use_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at TEXT,
    name TEXT,
    resume_id TEXT,
    result TEXT,
    UNIQUE (tool_use_id, seq)
) STRICT;
CREATE TABLE "edges" (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL
        CHECK (kind IN ('dispatch', 'teammate', 'continuation', 'message', 'launch')),
    parent INTEGER REFERENCES agents (id),
    child INTEGER NOT NULL REFERENCES agents (id),
    tool_use_id TEXT,
    team_name TEXT,
    team_dir TEXT,
    CHECK (kind NOT IN ('dispatch', 'message', 'launch') OR parent IS NOT NULL),
    UNIQUE (kind, child)
) STRICT;
CREATE TABLE cloud_roster (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    source TEXT NOT NULL,
    comment_id INTEGER,
    written_at TEXT,
    written_at_ms INTEGER,
    checked_at_ms INTEGER NOT NULL,
    error TEXT
) STRICT;
CREATE TABLE cloud_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL UNIQUE,
    first_seen_ms INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    parent_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('working', 'blocked', 'review_ready', 'completed', 'failed')),
    model TEXT,
    tags TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER,
    url TEXT
) STRICT;
INSERT INTO sessions (session_id, project_dir, path, stub, cost_usd, run_ms, process_root, started_at, unpriced, active_ms, wait_ms, agent_ms) VALUES
    ('s-alpha', '-work-alpha', '/cfg/projects/-work-alpha/s-alpha.jsonl', 0, 0.0399, 150000, 's-alpha', '2026-10-08T11:00:00.000Z', 0, 150000, 0, 30000),
    ('s-alpha-next', '-work-alpha', '/cfg/projects/-work-alpha/s-alpha-next.jsonl', 0, 0.00665, 10000, 's-alpha', '2026-10-08T11:03:00.000Z', 0, 10000, 0, 0),
    ('s-beta', '-work-alpha', '/cfg/projects/-work-alpha/s-beta.jsonl', 0, 0.00665, 18000, 's-beta', '2026-10-08T11:01:22.000Z', 0, 18000, 0, 0),
    ('s-gamma', '-work-alpha', '/cfg/projects/-work-alpha/s-gamma.jsonl', 0, 0.00665, 30000, 's-gamma', '2026-10-08T11:01:15.000Z', 0, 30000, 0, 0);
INSERT INTO agents (id, session_id, agent_id, kind, path, agent_type, description, spawn_depth, team_name, unresolved, model, effort, cwd, git_branch, version, name, cost_usd, run_ms, wait_ms, unpriced, context_tokens, context_pct, hook_state, hook_waiting_for, hook_at_ms, outcome, followups, context_peak_pct, role, name_charge, own_charge, own_charge_source, finished, dispatch_result) VALUES
    (1, 's-alpha', NULL, 'orchestrator', '/cfg/projects/-work-alpha/s-alpha.jsonl', NULL, NULL, NULL, NULL, NULL, 'claude-haiku-4-5', 'high', '/work/alpha', 'feat/lorem', '2.1.300', 'alpha-1', 0.0266, 150000, 0, 0, 50200, 25.1, NULL, NULL, NULL, NULL, NULL, 25.1, NULL, 1, 1, 'branch', NULL, NULL),
    (2, 's-alpha-next', NULL, 'orchestrator', '/cfg/projects/-work-alpha/s-alpha-next.jsonl', NULL, NULL, NULL, NULL, NULL, 'claude-haiku-4-5', 'high', '/work/alpha', 'feat/lorem', '2.1.300', NULL, 0.00665, 10000, 0, 0, 50200, 25.1, NULL, NULL, NULL, NULL, NULL, 25.1, NULL, NULL, 1, 'branch', NULL, NULL),
    (3, 's-alpha', 'a1', 'subagent', '/cfg/projects/-work-alpha/s-alpha/subagents/agent-a1.jsonl', 'implementer', 'Lorem a1', 1, NULL, NULL, 'claude-haiku-4-5', 'high', '/work/alpha', 'feat/lorem', '2.1.300', NULL, 0.00665, 30000, 0, 0, 50200, 25.1, NULL, NULL, NULL, 'completed', 0, 25.1, NULL, NULL, 1, 'branch', 1, 'answered'),
    (4, 's-alpha', 'm1', 'teammate', '/cfg/projects/-work-alpha/s-alpha/subagents/agent-m1.jsonl', 'teammate', NULL, NULL, 'session-lorem', NULL, 'claude-haiku-4-5', 'high', NULL, NULL, NULL, 'mate', 0.00665, 0, 0, 0, 50200, 25.1, 'needs_you', 'Bash', 1791458101000, NULL, 0, 25.1, NULL, NULL, NULL, NULL, NULL, NULL),
    (5, 's-beta', NULL, 'orchestrator', '/cfg/projects/-work-alpha/s-beta.jsonl', NULL, NULL, NULL, NULL, NULL, 'claude-haiku-4-5', 'high', '/work/beta', 'feat/lorem', '2.1.300', 'beta-2', 0.00665, 18000, 0, 0, 50200, 25.1, NULL, NULL, NULL, NULL, NULL, 25.1, NULL, 2, 1, 'branch', NULL, NULL),
    (6, 's-gamma', NULL, 'orchestrator', '/cfg/projects/-work-alpha/s-gamma.jsonl', NULL, NULL, NULL, NULL, NULL, 'claude-haiku-4-5', 'high', '/work/alpha', 'feat/lorem', '2.1.300', 'gamma-3', 0.00665, 30000, 0, 0, 50200, 25.1, NULL, NULL, NULL, NULL, NULL, 25.1, NULL, 3, 1, 'branch', NULL, NULL);
INSERT INTO offsets (path, byte_offset, volume, file_index, check_hash) VALUES
    ('/cfg/projects/-work-alpha/s-alpha.jsonl', 1400, 1, '101', 1101),
    ('/cfg/projects/-work-alpha/s-alpha-next.jsonl', 200, 1, '102', 1102),
    ('/cfg/projects/-work-alpha/s-alpha/subagents/agent-a1.jsonl', 200, 1, '103', 1103),
    ('/cfg/projects/-work-alpha/s-alpha/subagents/agent-m1.jsonl', 100, 1, '104', 1104),
    ('/cfg/projects/-work-alpha/s-beta.jsonl', 300, 1, '105', 1105),
    ('/cfg/projects/-work-alpha/s-gamma.jsonl', 300, 1, '106', 1106);
INSERT INTO events (id, session_id, agent_id, type, subtype, uuid, parent_uuid, request_id, timestamp, file, byte_offset, raw, cwd, git_branch, custom_title, request_key, model, usage, output_tokens, cost_usd, tool_uses, tool_results, prompt, notification_task, notification_status, message_to, api_error, sent_msg_id, peer_msg_id, peer_name, peer_message) VALUES
    (1, 's-alpha', NULL, 'custom-title', NULL, NULL, NULL, NULL, NULL, '/cfg/projects/-work-alpha/s-alpha.jsonl', 0, '{"customTitle":"alpha-1","type":"custom-title"}', NULL, NULL, 'alpha-1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (2, 's-alpha', NULL, 'user', NULL, 'a-01', NULL, NULL, '2026-10-08T11:00:00.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 100, '{"cwd":"/work/alpha","gitBranch":"feat/lorem","message":{"content":"Lorem ipsum dolor.","role":"user"},"origin":{"kind":"human"},"session_id":"s-alpha","timestamp":"2026-10-08T11:00:00.000Z","type":"user","uuid":"a-01","version":"2.1.300"}', '/work/alpha', 'feat/lorem', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (3, 's-alpha', NULL, 'assistant', NULL, 'a-02', NULL, 'req-a-02', '2026-10-08T11:00:10.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 200, '{"effort":"high","message":{"content":[{"id":"toolu_1","input":{},"name":"Agent","type":"tool_use"}],"id":"msg-a-02","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-a-02","timestamp":"2026-10-08T11:00:10.000Z","type":"assistant","uuid":"a-02"}', NULL, NULL, NULL, 'req-a-02', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, '[["toolu_1","Agent"]]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (4, 's-alpha', NULL, 'user', NULL, 'a-03', NULL, NULL, '2026-10-08T11:01:00.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 300, '{"message":{"content":[{"content":"Lorem done.","tool_use_id":"toolu_1","type":"tool_result"}],"role":"user"},"timestamp":"2026-10-08T11:01:00.000Z","toolUseResult":{"status":"completed"},"type":"user","uuid":"a-03"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '["toolu_1"]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (5, 's-alpha', NULL, 'assistant', NULL, 'a-04', NULL, 'req-a-04', '2026-10-08T11:01:10.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 400, '{"effort":"high","message":{"content":[{"id":"toolu_bg","input":{"command":"claude --bg -n gamma-3 ''Lorem ipsum''"},"name":"Bash","type":"tool_use"}],"id":"msg-a-04","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-a-04","timestamp":"2026-10-08T11:01:10.000Z","type":"assistant","uuid":"a-04"}', NULL, NULL, NULL, 'req-a-04', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, '[["toolu_bg","Bash"]]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (6, 's-alpha', NULL, 'user', NULL, 'a-05', NULL, NULL, '2026-10-08T11:01:12.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 500, '{"message":{"content":[{"content":"backgrounded · bg-3","tool_use_id":"toolu_bg","type":"tool_result"}],"role":"user"},"timestamp":"2026-10-08T11:01:12.000Z","toolUseResult":{"stdout":"backgrounded · bg-3"},"type":"user","uuid":"a-05"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '["toolu_bg"]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (7, 's-alpha', NULL, 'assistant', NULL, 'a-06', NULL, 'req-a-06', '2026-10-08T11:01:20.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 600, '{"effort":"high","message":{"content":[{"id":"toolu_msg","input":{"message":"Lorem.","to":"beta-2"},"name":"SendMessage","type":"tool_use"}],"id":"msg-a-06","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-a-06","timestamp":"2026-10-08T11:01:20.000Z","type":"assistant","uuid":"a-06"}', NULL, NULL, NULL, 'req-a-06', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, '[["toolu_msg","SendMessage"]]', NULL, NULL, NULL, NULL, '["beta-2"]', NULL, NULL, NULL, NULL, NULL),
    (8, 's-alpha', NULL, 'user', NULL, 'a-07', NULL, NULL, '2026-10-08T11:01:21.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 700, '{"message":{"content":[{"content":"sent","tool_use_id":"toolu_msg","type":"tool_result"}],"role":"user"},"timestamp":"2026-10-08T11:01:21.000Z","toolUseResult":{"message":"Lorem.","msg_id":"5e55ee00-0000-4000-8000-000000000001","success":true},"type":"user","uuid":"a-07"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '["toolu_msg"]', NULL, NULL, NULL, NULL, NULL, '5e55ee00-0000-4000-8000-000000000001', NULL, NULL, NULL),
    (9, 's-alpha', NULL, 'assistant', NULL, 'a-08', NULL, 'req-a-08', '2026-10-08T11:01:30.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 800, '{"effort":"high","message":{"content":[{"id":"toolu_cloud","input":{"command":"claude --cloud ''Lorem ipsum''"},"name":"Bash","type":"tool_use"}],"id":"msg-a-08","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-a-08","timestamp":"2026-10-08T11:01:30.000Z","type":"assistant","uuid":"a-08"}', NULL, NULL, NULL, 'req-a-08', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, '[["toolu_cloud","Bash"]]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (10, 's-alpha', NULL, 'user', NULL, 'a-09', NULL, NULL, '2026-10-08T11:01:35.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 900, '{"message":{"content":[{"content":"Session ID: session_lorem1\nView: https://claude.ai/code/session_lorem1","tool_use_id":"toolu_cloud","type":"tool_result"}],"role":"user"},"timestamp":"2026-10-08T11:01:35.000Z","toolUseResult":{"stdout":"Session ID: session_lorem1\nView: https://claude.ai/code/session_lorem1"},"type":"user","uuid":"a-09"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '["toolu_cloud"]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (11, 's-alpha', NULL, 'pr-link', NULL, NULL, NULL, NULL, '2026-10-08T11:02:00.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 1000, '{"prNumber":31,"prRepository":"acme/alpha","prUrl":"https://github.com/acme/alpha/pull/31","timestamp":"2026-10-08T11:02:00.000Z","type":"pr-link"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (12, 's-alpha', NULL, 'user', NULL, 'a-10', NULL, NULL, '2026-10-08T11:02:10.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 1100, '{"message":{"content":"<task-notification><task-id>a1</task-id><status>completed</status></task-notification>","role":"user"},"origin":{"kind":"task-notification"},"timestamp":"2026-10-08T11:02:10.000Z","type":"user","uuid":"a-10"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 'a1', 'completed', NULL, NULL, NULL, NULL, NULL, NULL),
    (13, 's-alpha', NULL, 'assistant', NULL, 'a-11', NULL, NULL, '2026-10-08T11:02:20.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 1200, '{"isApiErrorMessage":true,"message":{"content":[{"text":"Prompt is too long","type":"text"}],"model":"<synthetic>","usage":{}},"timestamp":"2026-10-08T11:02:20.000Z","type":"assistant","uuid":"a-11"}', NULL, NULL, NULL, 'a-11', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'prompt_too_long', NULL, NULL, NULL, NULL),
    (14, 's-alpha', NULL, 'system', 'compact_boundary', 'a-12', NULL, NULL, '2026-10-08T11:02:30.000Z', '/cfg/projects/-work-alpha/s-alpha.jsonl', 1300, '{"subtype":"compact_boundary","timestamp":"2026-10-08T11:02:30.000Z","type":"system","uuid":"a-12"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (15, 's-alpha-next', NULL, 'user', NULL, 'n-01', NULL, NULL, '2026-10-08T11:03:00.000Z', '/cfg/projects/-work-alpha/s-alpha-next.jsonl', 0, '{"cwd":"/work/alpha","gitBranch":"feat/lorem","message":{"content":"Lorem ipsum dolor.","role":"user"},"origin":{"kind":"human"},"session_id":"s-alpha","timestamp":"2026-10-08T11:03:00.000Z","type":"user","uuid":"n-01","version":"2.1.300"}', '/work/alpha', 'feat/lorem', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (16, 's-alpha-next', NULL, 'assistant', NULL, 'n-02', NULL, 'req-n-02', '2026-10-08T11:03:10.000Z', '/cfg/projects/-work-alpha/s-alpha-next.jsonl', 100, '{"effort":"high","message":{"content":[],"id":"msg-n-02","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-n-02","timestamp":"2026-10-08T11:03:10.000Z","type":"assistant","uuid":"n-02"}', NULL, NULL, NULL, 'req-n-02', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (17, 's-alpha', 'a1', 'user', NULL, 'b-01', NULL, NULL, '2026-10-08T11:00:20.000Z', '/cfg/projects/-work-alpha/s-alpha/subagents/agent-a1.jsonl', 0, '{"cwd":"/work/alpha","gitBranch":"feat/lorem","message":{"content":"Lorem ipsum dolor.","role":"user"},"origin":{"kind":"human"},"session_id":"s-alpha","timestamp":"2026-10-08T11:00:20.000Z","type":"user","uuid":"b-01","version":"2.1.300"}', '/work/alpha', 'feat/lorem', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (18, 's-alpha', 'a1', 'assistant', NULL, 'b-02', NULL, 'req-b-02', '2026-10-08T11:00:50.000Z', '/cfg/projects/-work-alpha/s-alpha/subagents/agent-a1.jsonl', 100, '{"effort":"high","message":{"content":[],"id":"msg-b-02","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-b-02","timestamp":"2026-10-08T11:00:50.000Z","type":"assistant","uuid":"b-02"}', NULL, NULL, NULL, 'req-b-02', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (19, 's-alpha', 'm1', 'assistant', NULL, 'c-01', NULL, 'req-c-01', '2026-10-08T11:02:00.000Z', '/cfg/projects/-work-alpha/s-alpha/subagents/agent-m1.jsonl', 0, '{"effort":"high","message":{"content":[],"id":"msg-c-01","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-c-01","timestamp":"2026-10-08T11:02:00.000Z","type":"assistant","uuid":"c-01"}', NULL, NULL, NULL, 'req-c-01', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (20, 's-beta', NULL, 'custom-title', NULL, NULL, NULL, NULL, NULL, '/cfg/projects/-work-alpha/s-beta.jsonl', 0, '{"customTitle":"beta-2","type":"custom-title"}', NULL, NULL, 'beta-2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (21, 's-beta', NULL, 'user', NULL, 'd-01', NULL, NULL, '2026-10-08T11:01:22.000Z', '/cfg/projects/-work-alpha/s-beta.jsonl', 100, '{"cwd":"/work/beta","isMeta":true,"message":{"content":"<cross-session-message from=\"alpha-1\">\nLorem ipsum.\n</cross-session-message>","role":"user"},"origin":{"from":"uds:cc-msg-0000","kind":"peer","msg_id":"5e55ee00-0000-4000-8000-000000000001","name":"alpha-1"},"session_id":"s-beta","timestamp":"2026-10-08T11:01:22.000Z","type":"user","uuid":"d-01"}', '/work/beta', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '5e55ee00-0000-4000-8000-000000000001', 'alpha-1', 1),
    (22, 's-beta', NULL, 'assistant', NULL, 'd-02', NULL, 'req-d-02', '2026-10-08T11:01:40.000Z', '/cfg/projects/-work-alpha/s-beta.jsonl', 200, '{"effort":"high","message":{"content":[],"id":"msg-d-02","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-d-02","timestamp":"2026-10-08T11:01:40.000Z","type":"assistant","uuid":"d-02"}', NULL, NULL, NULL, 'req-d-02', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (23, 's-gamma', NULL, 'custom-title', NULL, NULL, NULL, NULL, NULL, '/cfg/projects/-work-alpha/s-gamma.jsonl', 0, '{"customTitle":"gamma-3","type":"custom-title"}', NULL, NULL, 'gamma-3', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (24, 's-gamma', NULL, 'user', NULL, 'g-01', NULL, NULL, '2026-10-08T11:01:15.000Z', '/cfg/projects/-work-alpha/s-gamma.jsonl', 100, '{"cwd":"/work/alpha","gitBranch":"feat/lorem","message":{"content":"Lorem ipsum dolor.","role":"user"},"origin":{"kind":"human"},"session_id":"s-gamma","timestamp":"2026-10-08T11:01:15.000Z","type":"user","uuid":"g-01","version":"2.1.300"}', '/work/alpha', 'feat/lorem', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
    (25, 's-gamma', NULL, 'assistant', NULL, 'g-02', NULL, 'req-g-02', '2026-10-08T11:01:45.000Z', '/cfg/projects/-work-alpha/s-gamma.jsonl', 200, '{"effort":"high","message":{"content":[],"id":"msg-g-02","model":"claude-haiku-4-5","usage":{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}},"requestId":"req-g-02","timestamp":"2026-10-08T11:01:45.000Z","type":"assistant","uuid":"g-02"}', NULL, NULL, NULL, 'req-g-02', 'claude-haiku-4-5', '{"cache_creation_input_tokens":200,"cache_read_input_tokens":49000,"input_tokens":1000,"output_tokens":100}', 100, 0.00665, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO github_links (id, session_id, pr_number, pr_url, pr_repository, linked_at) VALUES
    (1, 's-alpha', 31, 'https://github.com/acme/alpha/pull/31', 'acme/alpha', '2026-10-08T11:02:00.000Z');
INSERT INTO meta (key, value) VALUES
    ('rollup', '6'),
    ('prices', '{
  "$comment": "First-party API $/MTok for audit.mjs. Re-verify against the source when a model ships or audit.mjs warns of an unpriced model. The cost-state total runs ~10% under by scope (#116), so it is no price check; the per-model check on cost-state''s own tokens is (#141). A model''s \"longPrompt\" is the tier whose prices replace the base ones for a request with more than \"over\" prompt tokens (input + cache write + cache read). A model''s \"exception\" is a price Claude Code charges that differs from the published one: dated, named for the fix it waits on, and reported as an exception, not drift.",
  "verified": "2026-12-21",
  "source": "https://platform.claude.com/docs/en/about-claude/pricing",
  "webSearchPer1k": 10,
  "models": {
    "claude-fable-5-2": { "input": 8, "output": 40, "cacheWrite5m": 10, "cacheWrite1h": 16, "cacheRead": 0.2 },
    "claude-fable-5-1": { "input": 10, "output": 50, "cacheWrite5m": 12.5, "cacheWrite1h": 20, "cacheRead": 0.25 },
    "claude-opus-5-6": { "input": 4, "output": 20, "cacheWrite5m": 5, "cacheWrite1h": 8, "cacheRead": 0.2 },
    "claude-opus-5-5": { "input": 4, "output": 20, "cacheWrite5m": 5, "cacheWrite1h": 8, "cacheRead": 0.2 },
    "claude-opus-5": { "input": 5, "output": 25, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "cacheRead": 0.5 },
    "claude-sonnet-5-6": { "input": 2, "output": 10, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "cacheRead": 0.1 },
    "claude-sonnet-5-5": {
      "input": 2, "output": 10, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "cacheRead": 0.1,
      "exception": {
        "since": "2026-10-12",
        "price": { "cacheRead": 0.2 },
        "waitsOn": "Claude Code correcting its Sonnet 5.5 cache-read price to the published $0.10 (CC 2.1.296 already does; drop this once no audited cost-state is from CC 2.1.295 or older)"
      }
    },
    "claude-sonnet-5": { "input": 2, "output": 10, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "cacheRead": 0.2 },
    "claude-haiku-5-5": {
      "input": 0.1, "output": 0.5, "cacheWrite5m": 0.125, "cacheWrite1h": 0.2, "cacheRead": 0.01,
      "longPrompt": { "over": 100000, "input": 0.5, "output": 2.5, "cacheWrite5m": 0.625, "cacheWrite1h": 1, "cacheRead": 0.05 }
    },
    "claude-haiku-4-5": { "input": 1, "output": 5, "cacheWrite5m": 1.25, "cacheWrite1h": 2, "cacheRead": 0.1 }
  }
}
'),
    ('pricing_logic', '1'),
    ('model', '3'),
    ('tz', 'UTC'),
    ('windows', '{
  "$comment": "strate''s context window per model, in tokens. No transcript record carries a window size, so context % divides the latest request''s depth by this. A dated snapshot (claude-haiku-4-5-20251001) resolves to its base id; a model missing here gets no context %. Re-verify when a model ships. Only claude-opus-5-6 and claude-sonnet-5-6 were checked on 2026-12-22; the others keep their earlier values (claude-fable-5-2 2026-11-16; claude-fable-5-1, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5 2026-10-19; opus-5, sonnet-5, haiku-4-5 2026-10-06 Models API). A test requires every id in prices.json to resolve a window.",
  "verified": "2026-12-22",
  "source": "claude-fable-5-2: https://platform.claude.com/docs/en/models/overview, Compare models, Context window, 1M tokens (2026-11-16). claude-opus-5-6, claude-sonnet-5-6: same page (2026-12-22). claude-fable-5-1, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5: same page (2026-10-19). Others: Anthropic Models API, max_input_tokens (2026-10-06)",
  "models": {
    "claude-fable-5-2": 1000000,
    "claude-fable-5-1": 1000000,
    "claude-opus-5-6": 1000000,
    "claude-opus-5-5": 1000000,
    "claude-opus-5": 1000000,
    "claude-sonnet-5-6": 1000000,
    "claude-sonnet-5-5": 1000000,
    "claude-sonnet-5": 1000000,
    "claude-haiku-5-5": 1000000,
    "claude-haiku-4-5": 200000
  }
}
');
INSERT INTO registry (id, key, kind, session_id, pid, bg_id, name, cwd, started_at_ms, status, waiting_for, state, first_seen_ms, last_seen_ms, gone, waiting_since_ms) VALUES
    (1, 'pid:4101:1791457190000', 'interactive', 's-alpha', 4101, NULL, 'alpha-1', '/work/alpha', 1791457190000, 'busy', NULL, NULL, 1791458100000, 1791458100000, 0, NULL),
    (2, 'pid:4102:1791457190000', 'interactive', 's-beta', 4102, NULL, 'beta-2', '/work/beta', 1791457190000, 'waiting', 'permission', NULL, 1791458100000, 1791458100000, 0, 1791458100000),
    (3, 'id:bg-3', 'background', 's-gamma', NULL, 'bg-3', 'gamma-3', '/work/gamma', 1791457270000, NULL, NULL, 'running', 1791458100000, 1791458100000, 0, NULL);
INSERT INTO gh_repos (slug, owner, name, fetched_at, error) VALUES
    ('alpha', 'acme', 'alpha', 1791458100000, NULL);
INSERT INTO gh_issues (repo, number, title, state, created_at, closed_at, parent, sub_total, sub_completed, state_reason, reopened) VALUES
    ('alpha', 1, 'Lorem ipsum', 'CLOSED', '2026-10-08T09:00:00.000Z', '2026-10-08T10:30:00.000Z', NULL, 0, 0, 'COMPLETED', 0);
INSERT INTO gh_prs (repo, issue, number, state, created_at, merged_at, url, head_ref) VALUES
    ('alpha', 1, 31, 'MERGED', '2026-10-08T10:00:00.000Z', '2026-10-08T10:30:00.000Z', 'https://github.com/acme/alpha/pull/31', 'feat/lorem');
INSERT INTO audit_cells (id, session_id, agent_id, day, wall_ms, active_ms, wait_ms, cost_usd, unpriced, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, model, ask_ms, peer_messages) VALUES
    (2, 's-alpha-next', NULL, '2026-10-08', 10000, 10000, 0, 0.00665, 0, 1000, 100, 49000, 200, 'claude-haiku-4-5', 0, 0),
    (3, 's-alpha', NULL, '2026-10-08', 150000, 150000, 0, 0.0266, 0, 4000, 400, 196000, 800, 'claude-haiku-4-5', 0, 0),
    (4, 's-alpha', 'a1', '2026-10-08', 30000, 30000, 0, 0.00665, 0, 1000, 100, 49000, 200, 'claude-haiku-4-5', 0, 0),
    (5, 's-alpha', 'm1', '2026-10-08', 0, 0, 0, 0.00665, 0, 1000, 100, 49000, 200, 'claude-haiku-4-5', 0, 0),
    (6, 's-beta', NULL, '2026-10-08', 18000, 18000, 0, 0.00665, 0, 1000, 100, 49000, 200, 'claude-haiku-4-5', 0, 1),
    (7, 's-gamma', NULL, '2026-10-08', 30000, 30000, 0, 0.00665, 0, 1000, 100, 49000, 200, 'claude-haiku-4-5', 0, 0);
INSERT INTO gh_reverts (repo, number, reverted, merged_at) VALUES
    ('alpha', 32, 31, '2026-10-08T10:45:00.000Z');
INSERT INTO permission_waits (id, agent, tool_name, start_ms, end_ms) VALUES
    (1, 4, 'Bash', 1791458101000, NULL);
INSERT INTO charges (id, key, kind, repo, number, topic) VALUES
    (1, 'issue_alpha-1', 'issue', 'alpha', 1, NULL),
    (2, 'issue_beta-2', 'issue', 'beta', 2, NULL),
    (3, 'issue_gamma-3', 'issue', 'gamma', 3, NULL);
INSERT INTO launches (id, agent, tool_use_id, seq, at, name, resume_id, result) VALUES
    (1, 1, 'toolu_bg', 0, '2026-10-08T11:01:10.000Z', 'gamma-3', NULL, 'backgrounded · bg-3');
INSERT INTO edges (id, kind, parent, child, tool_use_id, team_name, team_dir) VALUES
    (1, 'continuation', 1, 2, NULL, NULL, NULL),
    (3, 'dispatch', 1, 3, 'toolu_1', NULL, NULL),
    (4, 'teammate', 1, 4, NULL, 'session-lorem', 'session-lorem'),
    (6, 'launch', 1, 6, 'toolu_bg', NULL, NULL),
    (7, 'message', 1, 5, NULL, NULL, NULL);
INSERT INTO cloud_roster (id, source, comment_id, written_at, written_at_ms, checked_at_ms, error) VALUES
    (1, 'Crawford-Young/docs#5', 1, '2026-10-08T11:14:00.000Z', 1791458040000, 1791458100000, NULL);
INSERT INTO cloud_sessions (id, session_id, first_seen_ms, seq, parent_id, title, status, model, tags, updated_at, updated_at_ms, url) VALUES
    (1, 'session_lorem1', 1791458100000, 0, NULL, 'Lorem session_lorem1', 'working', 'claude-haiku-4-5', '["lorem"]', '2026-10-08T11:10:00.000Z', 1791457800000, 'https://claude.ai/code/session_lorem1'),
    (2, 'session_lorem2', 1791458100000, 1, 'session_lorem1', 'Lorem session_lorem2', 'blocked', 'claude-haiku-4-5', '["lorem"]', '2026-10-08T11:10:00.000Z', 1791457800000, 'https://claude.ai/code/session_lorem2');
INSERT INTO sqlite_sequence (name, seq) VALUES
    ('cloud_sessions', 2);
CREATE UNIQUE INDEX agents_key ON agents (session_id, ifnull(agent_id, ''));
CREATE UNIQUE INDEX events_uuid ON events (uuid) WHERE uuid IS NOT NULL;
CREATE UNIQUE INDEX events_position ON events (file, byte_offset) WHERE uuid IS NULL;
CREATE INDEX events_file ON events (file);
CREATE INDEX events_agent ON events (session_id, agent_id);
CREATE INDEX events_request ON events (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX events_timestamp ON events (timestamp);
CREATE INDEX sessions_process_root ON sessions (process_root) WHERE process_root IS NOT NULL;
CREATE INDEX registry_session ON registry (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX audit_cells_session ON audit_cells (session_id, agent_id);
CREATE INDEX audit_cells_day ON audit_cells (day);
CREATE INDEX events_notification ON events (session_id, notification_task)
    WHERE notification_task IS NOT NULL;
CREATE INDEX events_waste ON events (session_id)
    WHERE message_to IS NOT NULL OR api_error IS NOT NULL
        OR subtype IN ('compact_boundary', 'api_error');
CREATE INDEX events_sent_msg ON events (sent_msg_id) WHERE sent_msg_id IS NOT NULL;
CREATE INDEX events_peer_msg ON events (peer_msg_id) WHERE peer_msg_id IS NOT NULL;
CREATE INDEX events_session_time ON events (session_id, timestamp, type)
    WHERE timestamp IS NOT NULL;
CREATE UNIQUE INDEX permission_waits_open ON permission_waits (agent) WHERE end_ms IS NULL;
CREATE INDEX events_timeline ON events (
    session_id, agent_id, byte_offset, timestamp, type, request_key, tool_uses, tool_results,
    prompt
) WHERE timestamp IS NOT NULL;
CREATE VIEW latest_links AS
SELECT s.session_id, (SELECT l.session_id FROM sessions AS l
        WHERE l.session_id = s.session_id
            OR l.process_root = ifnull(s.process_root, s.session_id)
        ORDER BY l.started_at IS NULL, l.started_at DESC, l.session_id DESC LIMIT 1) AS latest
FROM sessions AS s;
CREATE INDEX events_requests ON events (
    request_key, output_tokens, timestamp, file, byte_offset, cost_usd, session_id, agent_id,
    usage IS NOT NULL
) WHERE usage IS NOT NULL;
CREATE VIEW requests AS
SELECT e.id, e.session_id, e.agent_id, e.request_key, e.timestamp, e.model, e.usage,
    e.output_tokens, e.cost_usd, e.byte_offset
FROM events AS e
WHERE e.usage IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM events AS o
    WHERE o.request_key = e.request_key AND o.usage IS NOT NULL AND o.id <> e.id
      AND (o.output_tokens > e.output_tokens OR (o.output_tokens = e.output_tokens
          AND (ifnull(o.timestamp, ''), o.file, o.byte_offset)
              < (ifnull(e.timestamp, ''), e.file, e.byte_offset)))
);
CREATE INDEX events_idle_notices ON events (session_id)
    WHERE type = 'user' AND agent_id IS NULL AND instr(raw, 'idle_notification') > 0;
CREATE VIEW needs_you AS
SELECT 'registry' AS source, r.id AS registry, a.id AS agent,
    ifnull(l.latest, r.session_id) AS session_id, NULL AS agent_id, r.waiting_for,
    r.waiting_since_ms AS since_ms
FROM registry AS r
LEFT JOIN latest_links AS l ON l.session_id = r.session_id
LEFT JOIN agents AS a ON a.session_id = ifnull(l.latest, r.session_id) AND a.agent_id IS NULL
WHERE r.gone = 0 AND (r.status IS 'waiting' AND r.waiting_for IS NOT NULL
    OR r.state IS 'blocked')
UNION ALL
SELECT 'hook', NULL, a.id, a.session_id, a.agent_id, a.hook_waiting_for, a.hook_at_ms
FROM agents AS a
WHERE a.hook_state = 'needs_you'
    AND a.session_id = (SELECT l.latest FROM latest_links AS l WHERE l.session_id = a.session_id)
    AND (EXISTS (SELECT 1 FROM registry AS r JOIN latest_links AS l ON l.session_id = r.session_id
            WHERE l.latest = a.session_id AND r.gone = 0)
        OR NOT EXISTS (SELECT 1 FROM registry AS r
            JOIN latest_links AS l ON l.session_id = r.session_id
            WHERE l.latest = a.session_id));
CREATE INDEX gh_prs_head_ref ON gh_prs (head_ref) WHERE head_ref IS NOT NULL;
CREATE VIEW agent_lanes AS
SELECT a.id AS agent,
    CASE
        WHEN a.kind <> 'orchestrator' THEN 'subagent'
        WHEN EXISTS (SELECT 1 FROM registry AS r
            JOIN sessions AS rs ON rs.session_id = r.session_id
            JOIN sessions AS s ON s.session_id = a.session_id
            WHERE r.kind = 'background'
                AND ifnull(rs.process_root, rs.session_id) = ifnull(s.process_root, s.session_id))
        THEN 'background-session'
        ELSE 'interactive'
    END AS lane
FROM agents AS a;
CREATE INDEX edges_child ON edges (child);
CREATE INDEX edges_tool_use ON edges (tool_use_id) WHERE tool_use_id IS NOT NULL;
CREATE VIEW spawn_parents AS
SELECT e.child, e.parent, e.kind
FROM edges AS e
WHERE e.parent IS NOT NULL AND e.kind IN ('dispatch', 'teammate', 'launch', 'message')
    AND NOT EXISTS (SELECT 1 FROM edges AS o
        WHERE o.child = e.child AND o.parent IS NOT NULL
            AND o.kind IN ('dispatch', 'teammate', 'launch', 'message')
            AND (o.kind = 'dispatch' AND e.kind <> 'dispatch'
                OR o.kind = 'teammate' AND e.kind IN ('launch', 'message')
                OR o.kind = 'launch' AND e.kind = 'message'));
CREATE VIEW agent_charges AS
WITH RECURSIVE up (agent, at, depth, seen) AS (
    SELECT id, id, 0, ',' || id || ',' FROM agents
    UNION ALL
    SELECT up.agent, p.parent, up.depth + 1, up.seen || p.parent || ','
    FROM up
    JOIN agents AS a ON a.id = up.at AND a.own_charge IS NULL
    JOIN spawn_parents AS p ON p.child = up.at
    WHERE up.depth < 32 AND instr(up.seen, ',' || p.parent || ',') = 0
),
found AS (
    SELECT up.agent, up.depth, h.id AS holder, h.own_charge AS charge,
        h.own_charge_source AS source
    FROM up JOIN agents AS h ON h.id = up.at
    WHERE h.own_charge IS NOT NULL
)
SELECT a.id AS agent, f.charge, f.holder,
    CASE WHEN f.charge IS NULL THEN 'unlinked' WHEN f.depth = 0 THEN f.source ELSE 'parent' END
        AS source
FROM agents AS a LEFT JOIN found AS f ON f.agent = a.id;
CREATE VIEW charge_costs AS
SELECT x.charge, sum(r.cost_usd) AS cost_usd, count(*) - count(r.cost_usd) AS unpriced
FROM requests AS r
LEFT JOIN agents AS a ON a.session_id = r.session_id
    AND ifnull(a.agent_id, '') = ifnull(r.agent_id, '')
LEFT JOIN agent_charges AS x ON x.agent = a.id
GROUP BY x.charge;
CREATE INDEX events_peer_messages ON events (session_id, agent_id, timestamp, peer_message)
    WHERE peer_message IS NOT NULL;
PRAGMA user_version = 27;
COMMIT;
