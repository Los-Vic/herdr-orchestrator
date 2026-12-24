# Changelog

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
