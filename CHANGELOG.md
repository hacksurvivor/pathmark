# Pathmark Changelog

The README keeps the newest user-facing changes at the top. Detailed, immutable release notes live here:

## Unreleased

- Antigravity (`agy`) first-class support: `antigravity` synthesis provider, `pathmark hook <event> --client=antigravity` (strict protojson `injectSteps`, `invocationNum` debouncing, `PLANNER_RESPONSE` transcript parsing, `harness:antigravity`), and `pathmark setup antigravity`.
- Synthesis fallback chain (`PATHMARK_SYNTHESIS_PROVIDER=claude,codex,antigravity` or `PATHMARK_SYNTHESIS_FALLBACKS`) with rate-limit/quota fail-fast in `pathmark dream` and `pathmark review`.
- Optional hybrid semantic + FTS5 search (`pathmark embed`, SQLite `record_embeddings` + RRF with graceful lexical fallback; supports `openai-compatible`, `ollama`, and `command` embedders).
- Priority-ranked session-start snapshots (`pinned` and `decision`/`constraint`/`gotcha` facts stay ahead of newer routine history under tight character budgets).
- `pathmark apply-aliases [--apply]` rewrites legacy `project:<alias>` tags across historical records, and `pathmark compact --apply [--vacuum]` reclaims SQLite freelist space with `VACUUM`.
- `pathmark review`: an agent reviewer approves or rejects pending conclusions against the evidence they cite, so proposals don't pile up for a person.
- Capture tags a project by its git repository: a worktree counts as its main repo and a subfolder as its repo; T3 Code scratch threads get `project:personal`.
- Captures carry `harness:claude-code`, `harness:codex`, `harness:antigravity` or `harness:portable`, so sessions across harnesses stay distinct.

## Releases

- [v0.2.2](docs/releases/v0.2.2.md): relayed messages (T3 tool messages, delegate results, notifications, handoffs) are tagged at capture and never count as the user's words for dream auto-approval.
- [v0.2.1](docs/releases/v0.2.1.md): the session-start snapshot finds the current project's conclusions in large stores, snapshot lookups use project aliases and respect namespaces, and replacements keep their page tags.
- [v0.2.0](docs/releases/v0.2.0.md): `pathmark dream` consolidates captured sessions unattended (optional auto-approval of conclusions grounded in the user's own words, contradicted conclusions replaced with history kept, reviewed evidence remembered). `pathmark import --merge` keeps two copies of a store in step, approvals and deletes included; retention now expires only automatic capture and keeps cited evidence.
- [v0.1.17](docs/releases/v0.1.17.md) — `pathmark setup claude-code --apply-permissions` lets Claude Code run Pathmark's local read-only tools without prompts or auto-mode classifier round-trips; the allow list is derived from and tested against tool annotations.
- [v0.1.16](docs/releases/v0.1.16.md) — Claude Code gets auto-capture hooks, a user-scoped install, and a `claude` synthesis preset; `pathmark import-native claude-code` brings Claude Code auto-memory into the shared store; every MCP tool now carries annotations and the server sends usage instructions that survive deferred tool search.
- [v0.1.15](docs/releases/v0.1.15.md) — proactive Codex memory remains automatic but is quiet by default, with visible recall available as an explicit audit mode and vulnerable transitive dependencies updated.
- [v0.1.14](docs/releases/v0.1.14.md) — workspace, project, and namespace filters now recover approved conclusions through their shared evidence scope without leaking foreign or mixed-scope memory.
- [v0.1.13](docs/releases/v0.1.13.md) — multi-intent proactive recall, safe conversational answers, explicit recall feedback, and progressive consolidation.
- [v0.1.12](docs/releases/v0.1.12.md) — official MCP Registry compatibility and release-time metadata validation.
- [v0.1.11](docs/releases/v0.1.11.md) — intent-first recall, proactive consolidation, evidence provenance, memory chat CLI, and memory-value audit.
- [v0.1.9](docs/releases/v0.1.9.md) — authorship, citation, and dependency maintenance.
- [v0.1.8](docs/releases/v0.1.8.md) — production release preparation.
- [v0.1.7](docs/releases/v0.1.7.md) — Build Week infrastructure and portable memory operations.
- [v0.1.6](docs/releases/v0.1.6.md) — namespace isolation and portable harness support.
- [v0.1.5](docs/releases/v0.1.5.md) — retrieval, security, and synthesis hardening.
- [v0.1.4](docs/releases/v0.1.4.md) — proactive and visible Codex recall.
- [v0.1.3](docs/releases/v0.1.3.md) — Codex auto-capture and project-scoped recall.
- [v0.1.2](docs/releases/v0.1.2.md) — transparent memory-use metadata.
- [v0.1.1](docs/releases/v0.1.1.md) — initial maintenance release.
- [v0.1.0](docs/releases/v0.1.0.md) — first public release.
