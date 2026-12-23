# Changelog

## [0.1.0] - 2026-12-24

- Initial Pi package release of `herdr-orchestrator`.
- Added `herdr_dispatch` tool for launching and reusing role-based sub-agents in Herdr panes.
- Added Master-Stack split layout management, long-task Markdown staging, and automatic reaping of finished workers.
- Added sub-agent role guards (read-only enforcement, Git mutation guard, nested dispatch guard) and parent single-writer collision lock.
- Added dynamic tier-switching commands (`/plan`, `/deep`, `/exec`) and worker commands (`/workers`, `/focus`).
