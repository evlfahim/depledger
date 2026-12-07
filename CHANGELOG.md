# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-07

First release: a local-first dependency ledger that records why every pin
exists, how risky a bump is, and applies the bump with verification and
automatic rollback.

### Added

- **Append-only JSONL ledger** (`src/core/ledger.ts`) — every pin, reason,
  bump, rejection and rollback is a durable event with a replayable history;
  schema validation rejects unknown fields and corrupt lines are skipped on
  replay.
- **Reason-per-pin enforcement** (`src/core/reasons.ts`) —
  `depledger pin add <pkg> --reason "..."` validates the reason before it
  touches the ledger; `depledger pin lint` flags every pin lacking a
  meaningful reason.
- **Normalized manifest scanners** (`src/core/scanners.ts`) for
  package.json / package-lock.json (lockfileVersion 1/2/3), requirements.txt
  and poetry.lock (Poetry 1.x and 2.x), emitting normalized pins with
  ecosystem, source and dev flags.
- **Registry and OSV advisory adapters** (`src/core/adapters.ts`,
  `src/core/live.ts`) behind a `DataSource` interface, with an on-disk
  `DiskCache` (TTL, atomic writes, null sentinels) and an `--offline` fixture
  mode — no keys, no paid service, no network required.
- **Changelog diff engine** (`src/core/changelog.ts`) that parses
  Keep-a-Changelog markdown (with a GitHub compare API fallback) and
  classifies entries between two versions as breaking / security / feat /
  fix / other.
- **Risk scorer** (`src/core/risk.ts`) with explicit, exported weights —
  semver distance, CVE severity, breaking-entry count, pin age and
  test-coverage relief — and named bands (low / moderate / high / critical).
- **Bump planner** (`src/core/planner.ts`) — `depledger bump plan` writes a
  digest-stamped plan file containing the diff, risk band, changelog summary
  and rollback command; the digest is stable across identical inputs.
- **Two-phase apply** (`src/core/apply.ts`) — `depledger bump apply` requires
  a matching plan digest, runs install plus the configured test command, and
  auto-restores manifest and ledger (appending a `rollback` event) on
  failure.
- **`depledger audit --ci` policy gate** (`src/core/audit.ts`) with distinct
  exit codes: 2 = unexplained pin, 3 = stale critical CVE, 4 = risk above
  threshold; configurable via JSON policy file or CLI flags.
- **Markdown and HTML reports** (`src/core/report.ts`) —
  `depledger report` renders pins, reasons, age, CVEs and risk band.
- **Read-only local web viewer** (`src/web/`) — a `node:http` server
  rendering ledger history, risk bands and changelog diffs straight from the
  JSONL store; zero cloud, zero build step.
- **VS Code extension scaffold** (`src/extension/`) — spawns
  `depledger --json` as a subprocess, parses NDJSON events and renders them
  in webview panels; commands `depledger.report`, `depledger.audit`,
  `depledger.bump`. Packaged as a `.vsix` via `npm run package` (esbuild +
  fflate, no native deps).
- **Scriptable everywhere** — `--json` on every command emits newline-
  delimited JSON events for editors, CI and other plugin hosts.
- **Layer enforcement** — dependency-cruiser rule `core-no-dom-modules` plus
  `test/layering.test.ts` guarantee `src/core` stays free of DOM, editor and
  global filesystem imports.
- **Multi-ecosystem adapter interface** so pip / Cargo / Go backends can be
  added without touching core logic.

### Testing

- 240+ vitest tests across 13 files, no live network; offline fixtures,
  corrupt-ledger handling, digest mismatch, downgrade rejection and rollback
  paths all covered.
