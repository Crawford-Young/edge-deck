# edge-deck

A fullscreen touch app for a 2560x720 display. Built with Tauri v2, React, Vite and Tailwind, styled entirely with `@crawfordyoung/ui`.

Status: the window places itself on the 2560x720 display, the setup rail switches between Stream and Code, and the app follows OBS stream state. The Code setup shows live data: the header, "Needs you" and the "Agents" web come from the in-process agents engine, and the GitHub panel lists PRs and issues through `gh`. The Stream setup drives OBS and shows stream health and Twitch sign-in; its chat and event lists are placeholders until the library's feed pieces ship.

## Setup rail

A 112px rail at the left edge lists the setups (Stream, Code) as 96px touch targets, with a clock at the bottom. Tapping one switches setup, and the last tapped setup is restored on launch (kept in the webview's `localStorage`). When OBS starts streaming the app switches to Stream by itself, and when the stream ends it returns to the last tapped setup. A tap during a stream is respected until the stream state next changes. The rules are a pure reducer in `src/setups.ts`; `src/useSetups.ts` wires it to storage and the `obs-state` event.

## Code setup

`src/code/CodeSetup.tsx` lays out a 56px header (running time, session and daily cost, agent count, an "N need you" chip) above three panels: "Needs you" (580px, longest wait first, ages tick each second), "Agents" (fills the rest) and "GitHub" (640px). It is laid out to fit the 2448x720 main area; each panel body scrolls inside itself (a scrolling body is keyboard focusable, named by its panel title, with a visible focus ring). `Panel` is the reusable labelled frame, and `useNow` is the one-second clock hook (each component that shows a ticking time calls it). A visually hidden "Code" `<h1>` names the page. Apart from the GitHub panel, which reads its own data (below), it is presentational: `App` passes it the `code_snapshot` document from `useCodeSnapshot` (`src/code/useCodeSnapshot.ts`), which subscribes to `code-changed` first and then reads, drops a read that a newer one has overtaken, and uses no timer. A failed read shows its message and keeps the last snapshot.

Each "Needs you" row that has a focus target is a button at least 96px tall (`min-h-24`) that calls `focusTerminal`; its keyboard focus ring uses library tokens. Shared types (`FocusTarget`, `SessionKind`, the snapshot shapes) live in `src/code/types.ts`; `src/api.ts` re-exports them.

## Stream setup

`src/stream/StreamSetup.tsx` lays out four panels left to right, in the Code setup's `Panel` frame: OBS (640px), Health (460px), Chat (fills the rest) and Events (560px), under a visually hidden "Stream" `<h1>`. `src/stream/useLive.ts` keeps the OBS and Twitch states current (subscribe first, then read; a read that lands after an event is dropped). Every control is a library `touch` size (96px).

- **OBS:** one button per scene in OBS's order, the program scene pressed (`aria-pressed`); a tap switches. Mic and Desktop are toggles, pressed while live; a muted one reads "Muted" in the warning tone. Start stream, and End stream on a second tap within `END_CONFIRM_MS` (4 s; the first tap reads "Tap again to end"); Start/Stop recording. The title row shows "Live" and "Recording". A refused command shows its message. Not connected, it reads "OBS isn't running", "OBS refused the password" or "Connecting to OBS…", each with how it recovers.
- **Health:** six tiles: uptime, viewers (Twitch; "—" without a count), bitrate, dropped frames, CPU and render lag (`renderSkippedPct`, frames OBS missed rendering, with "Avg render N ms" under it). Uptime, bitrate and dropped frames read "Not live" when not streaming; dropped frames past `health.droppedWarnPct` reads "Over N%" in the warning tone. Empty until OBS connects.
- **Chat and Events:** until signed in, each shows the sign-in state (`TwitchSignIn.tsx`): "Checking Twitch sign-in…", "Twitch isn't set up yet" (the owner registers the app), a "Sign in to Twitch" button, the device code with the page to enter it at, a failed sign-in ("Twitch sign-in failed") with "Try again" (a new code), or, when a signed-in session or the credential store fails, "Twitch is unavailable" with the message and no button (it reconnects on its own with the saved tokens). Signed in, Events names the account with a "Sign out" button, a feed Twitch refused reads "Follows won't show: <reason>" (chat in Chat, the rest in Events), and each list is a placeholder with its count (`ChatList.tsx`, `EventList.tsx`, one file each to swap for the library's live-follow feed and feed event row). Signed in, the panel body does not scroll: the list fills a `flex-1 min-h-0` slot and owns its scroller (the placeholders clip).

## Agent web

The "Agents" panel (`src/code/AgentsPanel.tsx`) draws `src/code/graph/AgentWeb.tsx`: a React Flow canvas (`@xyflow/react`) of one island per live root session, each laid out by a deterministic d3-force simulation (`src/code/graph/layout.ts`, `d3-force`) and placed side by side with a gap between islands. In the normal look a force keeps every node's footprint (its disc plus its label block) clear of every other node's, so a child never sits on its parent's labels; label sizes are unchanged. Each node is the library's `AgentNodeRing` (`@crawfordyoung/ui` 0.34). A layout runs again only when membership, depth, edges or the dense flag change, so a state or cost update does not move nodes; a surviving node keeps its place and a new one starts at the island's centroid seed, next to its parent. After each layout the islands are re-packed left to right with no overlap, and an island that need not move stays put.

- Dense look: when the total agent count across islands is more than `DENSE_NODE_COUNT` (24), nodes shrink with depth (84px at the root, 12px less per step, never under 48px), only the root, hubs (an agent with at least 3 children) and agents that need you keep their label (a dense label never renders below `MIN_LABEL_SCREEN_PX` on screen, `labelScale` in `rules.ts`), the layout uses its own force constants (`DENSE_LINK_DISTANCE_PX` and `DENSE_CHARGE_STRENGTH` in `layout.ts`), and the panel count reads "N total · N working · N finished · N deep" instead of the live count.
- Touch rule: a node must be at least 96px on screen to be tapped. A tap on a smaller node centres and zooms to just past that size instead of acting; a tap on a tappable node calls `focusTerminal` with its focus target (nothing if it has none), and a failure shows "Could not bring that terminal forward".
- Each island sits on a cluster target: its nodes' bounds plus each node's label block (`LABEL_BELOW_PX` 103, `LABEL_SIDE_PX` 55 in the normal look) plus `CLUSTER_PAD_PX` (48). Island packing (`ISLAND_GAP_PX`) spaces islands by these bounds. Every fit of the whole web (mount, auto-fit, Re-fit) frames the cluster targets, and pads the top by 127px (`REFIT_PANEL_PX` 96, the panel's 15px margin and a 16px gap) so nothing framed sits under the "Re-fit" button, which stays in the canvas's top-right corner. Tapping a cluster zooms to frame only that cluster's target.
- Auto-fit: after a layout change (islands added or moved) the view fits again until the user pans, zooms, pinches, drags a node, zooms to a cluster or tap-zooms. The "Re-fit" button (library `touch` size) fits all agents and turns auto-fit back on. A refetch with no layout change never moves the view.
- A "Needs you" row for a parked background session with no recorded reason reads "blocked in the background"; other waits with no reason read "—".
- The rules (counts, sizes, tappable, hubs) are pure functions in `src/code/graph/rules.ts`.

## GitHub panel

`src/code/GitHubPanel.tsx` lists the signed-in user's open PRs in any repo, then the open issues labelled `in-progress` that they are involved in (author, assignee, mentioned or commenter) in any repo or org. The title row counts them ("2 PRs · 1 issue"). Each PR row shows `owner/name#number`, its title, "Draft" for a draft, and the latest commit's check rollup: "Checks failing", "Checks passing" or "Checks pending", nothing when it has no checks. Each issue row shows `owner/name#number` and its title. Rows are not tappable yet.

A background thread (`src-tauri/src/github/`) runs the GitHub CLI, so `gh` must be installed and signed in. It reads the login once with `gh api user --jq .login` (validated as 1 to 39 letters, digits and `-`), then makes one `gh api graphql` request with two searches passed as GraphQL variables, never interpolated into the query or run through a shell: open PRs authored by that login, and open issues labelled `in-progress` that login is involved in (`involves:`), both skipping archived repos, newest-updated first, up to 50 each. It runs with no console window, and a run that takes longer than 20 seconds is killed and counted as an error. It fetches at launch, then every `REFRESH_INTERVAL` (60 seconds), and emits a `github-state` event only when the result changes; the webview reads `{ status, prs, issues }` with the `github_state` command (`githubState()` and `onGithubState()` in `src/api.ts`, wrapped by `src/code/useGithub.ts`; subscribe first, then read).

`status` is "loading" until the first run returns, then "ok", or one of these, each with empty lists and its own message in the panel:

- "gh-missing": `gh` is neither on `PATH` nor at the default install location `%ProgramFiles%\GitHub CLI\gh.exe` ("GitHub CLI not found. Install gh to see PRs and issues.").
- "signed-out": `gh` exits with code 4 or asks for `gh auth login` ("Not signed in to GitHub. Run gh auth login.").
- "error": anything else, such as no network or an unreadable response ("Couldn't reach GitHub. Retrying.").

Every failure is retried on the next tick, so signing in or getting the network back recovers without a restart. Installing `gh` recovers without a restart only for the default install location (`%ProgramFiles%\GitHub CLI`): the app looks for `gh` on the `PATH` it started with, and falls back to that location; `gh` installed elsewhere is found after an app restart. The thread stops when the app exits, which can wait for a `gh` run in flight: on the first refresh that is about 2 x 20 seconds (the login run, then the search run), later about 20 seconds.

## Window placement

The window starts hidden and is placed before it is shown. If an attached display is exactly 2560x720 physical pixels (horizontal), the app opens borderless and fullscreen on it, wherever Windows positions that display; it is found by size only, never by index, name or position. If two displays match, the leftmost wins, then the topmost. With no such display it opens as a normal decorated window centred on the primary display. The choice is a pure function in `src-tauri/src/placement.rs`.

## Cursor restore

Windows moves the mouse cursor to the touch point, so a tap on the Edge would leave the cursor there. When the window is fullscreen on the Edge, one background thread puts the cursor back at the last position the real mouse had off the Edge once a touch ends. A touch on the webview never reaches a mouse hook, so the thread hears touch through raw input instead: a hidden message-only window registered for the touchscreen (HID usage page 0x0D, usage 0x04, `RIDEV_INPUTSINK`). The touchscreen sends reports while any finger is down and stops when all lift, so every report restarts a 50 ms timer (`RESTORE_DELAY_MS`) and the timer firing means the touch ended. Drags, holds and pinches keep reporting, so nothing moves mid-gesture. The reports themselves are not parsed. A low-level mouse hook on the same thread keeps the real mouse's last position off the Edge. Events that carry the pen/touch signature Windows writes into a promoted mouse event's extra info never count, and any real mouse event cancels a pending restore so a mouse in use is never moved. When the timer fires the cursor moves back only if it is on the Edge and a position off the Edge is known: a real mouse moved onto the Edge with no touch is left alone, and nothing moves until the real mouse has been seen off the Edge. A failed start is logged to stderr and leaves the cursor alone. Every decision is the pure `Tracker` in `src-tauri/src/cursor/plan.rs`; the Win32 side is `src-tauri/src/cursor/windows.rs`. Other platforms build it as a no-op.

## OBS state and control

A background thread watches OBS over obs-websocket v5 on `127.0.0.1` so the shell can follow and drive it. It takes the port and password from OBS's own settings file, `%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json`, re-read before every connect attempt; edge-deck never stores, logs or emits the password. Turn the server on in OBS under Tools > WebSocket Server Settings. The webview reads `{ connection: "off" | "connecting" | "connected" | "auth-failed", streaming, recording, scenes, programScene, mic, desktop, health }` (the `ObsState` type in `src/api.ts`) with the `obs_state` command and gets each change as an `obs-state` event (`obsState()` and `onObsState()`; subscribe first, then read, so no change slips between). "off" means OBS is closed, its server is disabled or the file is missing; everything but `connection` resets when the connection drops. The watcher retries forever with a backoff capped at 10 seconds and stops when the app exits.

Once identified it reads the scene list (top first), the program scene, the `mic1` and `desktop1` special inputs and their mute state, and the stream and record state, then follows OBS's events for each, so a change made in OBS shows without polling; a scene collection, scene list or input change re-reads what it affects. Once a second it samples `GetStats` and `GetStreamStatus` into `health`: CPU, average frame render time, render-skipped and stream-dropped frames as percentages, bitrate from the byte delta over the receive interval, and uptime. `health.droppedWarnPct` carries the warning threshold (`DROPPED_WARN_PCT`, 1%). The `obs_set_scene`, `obs_set_mute`, `obs_stream` and `obs_record` commands queue a change for the connected socket and fail when OBS is not connected; the result shows when OBS reports it. The code is in `src-tauri/src/obs/`.

## Twitch

A background thread (`src-tauri/src/twitch/`) signs in to Twitch and feeds the Stream setup's chat, events and viewer count. The client ID is compiled in as `TWITCH_CLIENT_ID` (a public client, no secret); it is `None` until the app is registered in the Twitch developer console, and while it is `None` the state stays `not-configured` and nothing touches the network or the credential store.

- **Sign-in** is the OAuth device code grant: `twitch_sign_in` asks Twitch for a code (scopes `user:read:chat moderator:read:followers channel:read:subscriptions bits:read`), the state turns `pending` with the code and the page to enter it at, and the thread polls for the tokens at Twitch's interval (longer after `slow_down`). An expired or refused code goes back to the saved tokens, or `signed-out` when there are none. The access and refresh tokens are kept in Windows Credential Manager (`keyring-core`, service `edge-deck`, account `twitch`), never in a file. A 401 refreshes them once (the rotated refresh token is saved); a refresh Twitch refuses deletes them and turns `signed-out`, and signing in again recovers without a restart. The token is re-validated hourly. `twitch_sign_out` deletes the tokens and clears the feeds.
- **Chat and events** come from one EventSub WebSocket session: on `session_welcome` it subscribes to `channel.chat.message`, `channel.follow` v2, `channel.subscribe`, `channel.subscription.gift`, `channel.subscription.message`, `channel.raid` (into the channel) and `channel.cheer`. A subscription Twitch refuses with a 400 or 403 (a missing scope) is listed in `refused` and the rest still run; a duplicate (409) is fine. A lapsed keepalive or a closed socket reconnects: at once if the session held for 30 seconds (`stable_after`), otherwise after the error backoff, so a server that welcomes and then closes is not re-dialled in a loop. `session_reconnect` opens the new URL while the old socket keeps delivering, switches once the new one welcomes and keeps the subscriptions; an `authorization_revoked` revocation refreshes the tokens and starts a fresh session. Time spent in the viewer poll or the hourly validate does not count against the keepalive. DNS and TCP share one 10-second connect timeout, and a stop is checked between subscription calls, so app exit never waits on a stalled network for more than one call. A gifted sub's recipient is not listed (the gifter's event says it).
- **Rotated tokens** are taken before they are saved: the refresh token is one-time, so if the credential store refuses the new pair, the worker keeps it in memory, shows the error, and saves it on the retry instead of reusing the spent one. Request `Debug` output redacts the `Authorization` header and the `refresh_token`, `device_code` and `access_token` form fields; Response `Debug` redacts those fields in a JSON body and shows none of any other body.
- **Viewers** are read from Helix `GET /streams` every 30 seconds while signed in (`null` when offline).

The webview reads `{ auth, chat, events, viewers, refused }` with the `twitch_state` command and gets each change as a `twitch-state` event (`twitchState()`, `onTwitchState()`, `twitchSignIn()` and `twitchSignOut()` in `src/api.ts`). `auth.status` is `not-configured`, `checking`, `signed-out`, `pending` (`userCode`, `verificationUri`, `expiresAtMs`), `signed-in` (`login`), `error` (`message`: the device flow failed; `twitchSignIn()` starts a new code) or `unavailable` (`message`: a session or the credential store failed; the saved tokens are kept and `twitchSignIn()` retries them at once). Both retry the saved tokens with a backoff capped at 60 seconds. `chat` holds the last 200 lines oldest first (`id`, `user`, `color` or `null`, `text`, `atMs`); `events` the last 50 newest first (`id`, `kind`: `follow`, `sub`, `gift`, `resub`, `raid` or `cheer`, `user`, `detail`, `atMs`); `refused` the current session's refused subscriptions (`subscription`, `reason`; cleared when a new session starts subscribing). The store is read before the thread starts: with no saved tokens the state is `signed-out` at once; with saved tokens it is `checking` until the first validate (or refresh) answers, so the sign-in card never flashes.

## Terminal focus

The `focus_terminal` command (`focusTerminal()` in `src/api.ts`) brings a Claude session's Windows Terminal to the front. It walks the session's process ancestry to the nearest `WindowsTerminal.exe`, lists that process's visible windows and their tabs through UI Automation, and then, in this order: selects the first tab whose name is the session's title, with at most a status glyph before it, and raises its window; raises all of that terminal's windows if no tab matches; for a background session with no terminal, opens a new window running `wt.exe -w new claude attach <id>`, with claude run by the full path the registry poll finds (on PATH, else `%USERPROFILE%\.local\bin\claude.exe`), or bare `claude` from PATH when none is found; otherwise it fails with "no terminal window found for this session". Session ids are validated first (1 to 128 ASCII letters, digits, `-` and `_`) and passed as an argument vector, never through a shell. The decisions are pure functions in `src-tauri/src/focus/plan.rs`; the Win32 side is `src-tauri/src/focus/windows.rs`.

## Agents engine

The Code setup's data comes from strate-core's ingest engine, which edge-deck runs in-process (`src-tauri/src/agents/`) into a store of its own, `<app_data_dir>/edge-deck-agents.db`; it never opens or writes strate's store. The engine reads the Claude config dir (`CLAUDE_CONFIG_DIR`, else `~/.claude`) and polls `claude agents --json --all` every second when a `claude` binary is found. After each store change (debounced by the engine) the host emits a `code-changed` event with no payload; the webview answers it with the `code_snapshot` command, which returns `{ graphs, needsYou, header }` read through one long-lived read-only connection to the store. A background session (a graph node, its subagents, or a needs-you row) focuses by its short background id, the `<id>` of `claude attach <id>`, not by its session id; its kind comes from the registry row (`background` is background, any other kind interactive; with no kind, a pid means interactive). If the engine cannot start, `code_snapshot` returns that error rather than the app failing.

strate-core is a git dependency in `src-tauri/Cargo.toml`, pinned by `rev`, so a strate-core change reaches edge-deck only by bumping that rev.

## Prerequisites

- Windows 11 with WebView2 (preinstalled on Windows 11)
- Rust stable, MSVC toolchain (`rust-toolchain.toml` pins the channel and components)
- Visual Studio Build Tools with the "Desktop development with C++" workload
- Bun 1.4.2+ (see `packageManager` in `package.json`); it is both package manager and runtime, no separate Node install needed
- Windows maps a touch digitizer to the primary display, so touches on the Edge land on the main monitor until it is mapped. Run `multidigimon.exe -touch` and touch the Edge when the prompt is on that screen (one-time, per machine).

## Commands

```sh
bun install
bun run tauri dev       # run the app (Vite dev server on strict port 1421)
```

Gates (CI runs the same on `windows-latest`):

```sh
bun run typecheck
bun run lint
bun run test             # Vitest, 100% coverage thresholds
bun run build            # must run before cargo: Tauri embeds dist/
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
bun run tauri build --debug --no-bundle   # proves the app compiles
```
