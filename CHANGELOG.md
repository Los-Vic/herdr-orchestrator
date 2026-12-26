# Changelog

## [0.5.0] - 2026-12-26

- Added `herdr_report` terminating tool (`terminate: true`, `src/report.ts`) for sub-agent sessions and auto-injected `herdr_report` into explicit `--tools` allowlists (`resolveCliToolsArg`):
  - In synchronous `wait: true` mode, reports are persisted atomically and returned inline (`report`, `reportStatus`, `waitResult.message`) inside a single `herdr_dispatch` result — eliminating multi-worker `<hc>` message queue lag, bash double-quote backtick/`$VAR` command-substitution loss, and extra closing LLM turns.
  - In asynchronous `wait: false` mode, `herdr_report` delivers verbatim summaries via `hc send <parent> -- <summary>` argv execution without shell parsing.
- Added role-level `autoCloseOnDone` override, `keepIdleSeconds` idle-TTL pane retention (with automatic timer reaping and `/roles` editor support), and model/role drift detection (`recreatedReason`) when reusing existing worker terminals.
- Added `stat`-backed config caching (`loadHarnessConfigCached`) and zero-child short-circuiting in `registerOrchestratorGuards` so parent edits incur zero `hc` subprocess spawns when no workers are active; hardened Git/Herdr guards to block `checkout|restore|clean|stash|apply|am|revert`, `hc file write|edit`, cross-terminal `hc kill|rm|interrupt`, and concurrent parent Git mutations while a writable worker is running.
- Improved `herdr_dispatch` wait-loop diagnostics and UX: captured `tailOutput` on `timeout`, added optional `killOnTimeout`, ignored unattributed parent terminal messages during single-worker waits, checked `waitForTerminalPane` result in `adoptTerminalWithLabels`, added incremental batch `onUpdate` progress, added custom TUI `renderCall` / `renderResult` components (`@earendil-works/pi-tui`), and added `pruneTaskStorageDir` (`layout.maxTaskFiles`, default `60`).

## [0.4.1] - 2026-12-25

- Added a serialized background deferred reaper (`DEFAULT_DEFERRED_REAP_DELAYS_MS`) so sub-agents that report early via `hc send` (`reason: "message"`) while still streaming their closing turn are automatically closed and removed from the parent footer as soon as their turn settles, without killing them mid-turn.
- Added pre-dispatch reaping and pre-wait footer status refresh in `herdr_dispatch`, plus proactive finished-sibling reclamation in `attachSplitLayout` (even below `maxStackPanes`), preventing new split workers from stacking below already-completed panes or leaving stale `hc[...:working]` entries in the parent status bar.
- Added `inFlightAddresses` and `minTurnByAddress` protection (`isChildAutoReapable` / `ReapWorkersOptions`) so reused or concurrently launching workers are never prematurely reaped before completing their newly dispatched turn, and cleaned up background timers on `session_shutdown` / `session_start`.
- Updated `buildDispatchPayload` `hc send` instructions to encourage concise single-line local wrap-ups after reporting to the parent, and added regression tests in `test/orchestrator.test.ts`.

## [0.4.0] - 2026-12-25

- Added built-in default roles (`BUILTIN_ROLES`: `implementer`, `scout`, `reviewer`) so `herdr_dispatch` works out of the box without requiring a manual `harness.json`.
- Added model tier inheritance via `resolveRoleModel`: roles without a `tier`, with `tier: "inherit"`, or referencing an undefined tier automatically fall back to the parent session's active model (`ctx.model`) and thinking level (`pi.getThinkingLevel()` / `ctx.thinkingLevel`), reporting `tierFallbackWarning` when `tiers` is non-empty and a referenced tier is missing.
- Extended `applyRawLayer` to support clearing/resetting inherited optional role fields with `null` (and `""` / `"inherit"` for `tier`, `"inherit"` for `thinking`, `[]` for `tools`) and added `loadHarnessConfigWithSources` plus config persistence helpers (`saveRoleToConfig`, `removeRoleFromConfig`, `restoreRoleInConfig`, `saveTierToConfig`, `getConfigFilePath`, `readRawHarnessFile`, `writeRawHarnessFile`, `sanitizeRoleId`).
- Added interactive `/roles` command (`src/roles-command.ts`) with argument autocompletion supporting `list`, `show`, `add`, `edit` (looping field menu), `remove`, `reset`, `tiers` (model picker backed by `ctx.scopedModels` / `ctx.modelRegistry.getAvailable()`), and `init [global|project]`.
- Updated `herdr_dispatch` descriptions, `bootConfig` fallback, `README.md`, and expanded unit tests in `test/orchestrator.test.ts`.

## [0.3.0] - 2026-12-25

- Added native parallel batch dispatch & synchronous convergence via `herdr_dispatch({ workers: [...], wait: true })`, with auto-numbering for non-singleton unnamed workers (e.g. `scout-1`, `scout-2`), pre-flight duplicate/working conflict checks, concurrent launch/send via `Promise.all`, and out-of-order `hc send` message convergence.
- Added `--` argument separator to all `hc send` calls (both `herdr_dispatch` execution and `buildDispatchPayload` prompt templates) to prevent payloads starting with `- ` from being parsed as CLI flags.
- Defaulted `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` at `herdrOrchestrator(pi)` startup to avoid Windows `gbk` encoding failures in child Python processes.
- Graceful fallback when a custom `name` is passed to a `singleton: true` role: uses the fixed `role.terminal` and returns `nameIgnoredWarning` instead of throwing (batch mode still rejects duplicate singleton roles or duplicate resolved terminal names).
- Fixed `reapedInCurrentTurn` being set prematurely when live child terminals still remain after `autoReapIfNeeded`, ensuring `turn_end` performs final pane cleanup.
- Ignored `package-lock.json` in `.gitignore` and expanded unit tests in `test/orchestrator.test.ts`.

## [0.2.0] - 2026-12-24

- Added `layout.taskFileLineThreshold` (default `40`), `layout.defaultWaitTimeout` (default `600`), raised `layout.taskFileThreshold` default from `500` to `2500`, and added optional `role.maxTurnsHint` / `role.waitTimeout`.
- Added synchronous `wait` and `waitTimeout` options to `herdr_dispatch`, with `tailOutput` capture via `readTerminalOutput` when workers finish without `hc send`, and graceful abort handling without killing live workers.
- Optimized `listChildTerminals` with server-side `--label orchestrator.parent=<parent>` filtering and early return when empty (zero `hc get` calls).
- Eliminated redundant `turn_end` polling via `hasKnownChildren` and `reapedInCurrentTurn` tracking; reused `session_start` and post-reap terminal lists for footer refresh.
- Exported `buildDispatchPayload` with `maxTurnsHint` injection (deduplicated) and updated `promptGuidelines` and `harness.example.json` defaults (`reviewer` thinking `medium`, `maxTurnsHint: 12` for `scout`/`reviewer`).
- Added `node:test` unit tests in `test/orchestrator.test.ts`.

## [0.1.0] - 2026-12-24

- Initial Pi package release of `herdr-orchestrator`.
- Added `herdr_dispatch` tool for launching and reusing role-based sub-agents in Herdr panes.
- Added Master-Stack split layout management, long-task Markdown staging, and automatic reaping of finished workers.
- Added sub-agent role guards (read-only enforcement, Git mutation guard, nested dispatch guard) and parent single-writer collision lock.
- Added dynamic tier-switching commands (`/plan`, `/deep`, `/exec`) and worker commands (`/workers`, `/focus`).
