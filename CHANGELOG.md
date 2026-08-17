# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Preserve asynchronous background jobs in persistent TUI/RPC sessions and reject them with a reason in print/JSON sessions.
- Report concrete worker failure reasons, actual model metadata, normalized effort, and complete nested token/cost usage.
- Limit expanded TUI blocks to the end of final agent responses and keep internal traces out of model-visible content.
- Require project trust before loading project-local agent definitions.
- Harden agent frontmatter parsing and cross-platform process-tree cancellation.
- Use deterministic ephemeral child session IDs to enable provider prompt-cache reuse without persisting worker sessions.
- Organize runtime code, tests, and design documentation under `src/`, `test/`, and `docs/`.

### Added

- Regression coverage for malformed definitions, lifecycle policy, failure reasons, usage aggregation, capped rendering, chain output, and process-tree cancellation on Linux and Windows.
- Session-scoped `subagent_result` retrieval with per-worker availability and UTF-8 byte pagination, including access to fast parallel workers while siblings continue.
- A separately reported, session-persisted background usage ledger with exactly-once worker accounting and `/subagent-usage`.
- A workflow and persistent-agent-team roadmap covering completion batching, answer ownership, context forks, messaging, budgets, workspace safety, and richer control flow.

### Fixed

- Preserve later parallel responses with fair per-worker context budgets and literal chain placeholder substitution.
- Include nested tool-result usage and routed response-model metadata.
- Bound failed Windows cancellation and fall back when `taskkill` exits nonzero.
- Reject invalid configured effort instead of silently downgrading it.

## [0.1.0] - 2026-07-24

### Added

- Initial installable Pi package for single, parallel, and chained subagent workflows.
- Background job management, completion notifications, cancellation, and TUI status.
- Agent discovery from user and trusted project configuration directories.
- Type checking, unit tests, package validation, and GitHub Actions CI.

[Unreleased]: https://github.com/amffz9/pi-subagents/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/amffz9/pi-subagents/releases/tag/v0.1.0
