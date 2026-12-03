# CLAUDE.md — edge-deck

Apps-domain rules: `~/code/apps/CLAUDE.md`. A fullscreen touch app for a 2560x720 display (Tauri v2 + React).

## Gates

`bun run typecheck`, `bun run lint`, `bun run test` (100% coverage), `bun run build`, `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, `bun run coverage:rust` (cargo-llvm-cov; thresholds in `package.json`, live-desktop-only files excluded by name, reasons in the README), `bun run tauri build --debug --no-bundle`. Run `bun run build` before any cargo step: `generate_context!` embeds `dist/`.

## Rules

- Package manager and runtime is Bun (1.4.2, pinned in `packageManager`). Never npm, yarn or pnpm. `bunfig.toml` sets `[run] bun = true`, so no Node needed.
- TypeScript is pinned `~6.0.3` because typescript-eslint's peer range is `<6.1.0`. Don't bump it until typescript-eslint widens.
- `vitest` and `@vitest/coverage-v8` are pinned exactly to `5.1.0`: 5.1.1's forks pool calls `child.channel.unref()`, which Bun's child process lacks, so every test file fails to start under `[run] bun = true`. Move them together once a release works under Bun.
- `@tauri-apps/api` and `@tauri-apps/cli` stay on the `tauri` crate's minor. Dependabot ignores their minors (`.github/dependabot.yml`), so move them by hand in the same PR as a crate minor bump.
- Only the dark theme exists (`class="dark"` on `index.html`).
- Dev server port 1421 is strict (`vite.config.ts` and Tauri `devUrl`), so it runs beside strate's 1420; don't let it fall back.

## Architecture

- The Code setup's data is strate-core's ingest engine run in-process (`src-tauri/src/agents/`, its own store, never strate's). It emits `code-changed`; the webview re-reads the `code_snapshot` command (`src/code/useCodeSnapshot.ts`: subscribe first, then read, no timers). strate-core is a git dep pinned by `rev`.
- The engine's cloud lane reads the company roster on `CLOUD_ROSTER` (`agents/mod.rs`) through the GitHub panel's `gh` (`github::roster_runner`), never a token of edge-deck's own. The snapshot keeps it apart: cloud tabs never enter `graphs` or the header's `liveAgents`; they are `cloud` (`off` before a read, `unavailable` with a `reason`, `stale`, `ok`). Cloud waits are `needsYou` rows with `source: "cloud"` and a `url`; `open_url` (`open.rs`) opens only a plain `https://claude.ai/` page.
- The Agents panel's Cloud | Local tabs (Cloud first) keep both webs mounted, the hidden one `opacity-0`, `inert` and stacked beneath (never `display: none`, which zero-sizes React Flow and breaks its fits, nor `visibility: hidden`, which React Flow's inline `visibility: visible` on every measured node overrides). The switch sits in the canvas's top band that every fit keeps clear for Re-fit. `CloudWeb.tsx` reuses the local web's layout, cluster, tap and dense label rules (`denseLabel`, root/hub `zIndex`; a blocked session is the tag) through public exports and `asIsland` (`cloudLayout.ts`); its auto-fit is `useAutoFit.ts`, a copy of AgentWeb's inline one. A cloud tap or cloud "Needs you" row calls `openUrl`.
- The agent web is `src/code/graph/` (React Flow `@xyflow/react` + `d3-force` layout, one island per session; in the normal look a footprint force keeps disc-plus-label rectangles apart). Look and tap rules are pure functions in `graph/rules.ts` (dense past `DENSE_NODE_COUNT`, hubs, `MIN_TAP_PX` 96; a dense web names roots always, hubs from `DENSE_ALL_LABELS_ZOOM` 16/18, leaves never — `denseLabel`, selected from the store so a pan re-renders no node; roots and hubs sit above other nodes by `zIndex`); nodes are the library's `AgentNodeRing` (`@crawfordyoung/ui` 0.39). A tap on a node smaller than 96px on screen zooms to it; a tappable node calls `focusTerminal`. Fits frame cluster targets (nodes plus label footprint, `layout.ts`), padded at the top to clear the Re-fit button (plus a 16px gap), and re-run after a layout change until the user moves the view (a pan, wheel, pinch or node drag; a press that stays within `TAP_SLOP_PX` 8 is a tap and keeps it armed; Re-fit re-arms it). A background wait with a `bg_id` and no reason reads "blocked in the background" (`snapshot.rs`).
- After a touch on the Edge ends, the cursor goes back to its last real-mouse position off the Edge (`src-tauri/src/cursor/`): one thread holds a `WH_MOUSE_LL` hook (real-mouse position; events with the pen/touch signature in `dwExtraInfo` never count) and a message-only window registered for touchscreen raw input (`WM_INPUT`, 0x0D/0x04, `RIDEV_INPUTSINK`). A touch on the webview reaches no mouse hook, so each `WM_INPUT` re-arms a `RESTORE_DELAY_MS` thread timer, and its firing means the touch ended. A `CHECK_MS` (1 s) timer re-reads the monitors for the Edge (polled: a message-only window gets no `WM_DISPLAYCHANGE`) and reinstalls a hook Windows dropped (cursor moved, nothing heard). Decisions are the pure `plan::Tracker`. The hook never blocks or swallows an event, and the callbacks `try_borrow` the thread-local so nothing panics across FFI.
- Twitch is `src-tauri/src/twitch/`: one worker thread over injected transports (`http::Http`, `socket::Connect`, `store::TokenStore`, `mark::SignOutMark`), so tests run on scripted fakes (`fake.rs`) and never reach Twitch. Request building and reply parsing are pure (`auth`, `helix`, `eventsub`, `feed`). `TWITCH_CLIENT_ID` is `None` until the app is registered (`not-configured`, no network). Tokens live only in the OS credential store; a sign-out the store refused is remembered across restarts by a token-free marker file in the app data dir (path passed in from `lib.rs`).
- The Stream setup (`src/stream/`) reads `obs-state` and `twitch-state` through `useLive` (subscribe first, then read). Chat is the library's `LiveFeed` (`ChatList.tsx`, names kept only at 4.5:1 via `nameColor.ts`); events are `FeedEventRow`s (`EventList.tsx`) whose names carry sr-only kind text. Twitch's auth reads `checking` while saved tokens validate, never `signed-out`.
- `Panel`'s scrolling body is `tabIndex={0}` with `role="group"` named by the title (axe `scrollable-region-focusable`); `scroll={false}` stays unfocusable.
- Shared types (`FocusTarget`, `SessionKind`, snapshot shapes) live in `src/code/types.ts`; `src/api.ts` re-exports them. Keep `types.ts` free of imports from `api.ts` (no cycle).

## Traps

- This repo is PUBLIC. Fixtures are synthetic only (placeholder values, no real data or paths). Tokens go in the OS credential store, never in files, env examples or the repo.
- UI comes from `@crawfordyoung/ui`; new pieces land in the library first.
- The target display is 2560x720 touch. Touch targets are at least 96px, and tests find them by size, never by index or position.
