# DepLedger

> A local-first dependency ledger that records *why* every pin exists, what changed since, how risky a bump is, and then applies the bump with verification and automatic rollback — so decisions carry their reasoning instead of arriving as a bare PR diff.

Task: DepLedger: local-first dependency ledger that links every package and pin to why it is pinned, last bump, CVE and changelog diff, ending in a one-click bump + verify command; better than Renovate/Dependabot PRs by keeping the reason and risk attached instead of a bare diff, later a VS Code plugin #devtools #vscode #web _(idea from Jarvis)_

## Why it is better than what exists
- Renovate
- Dependabot
- npm audit / pip-audit
- socket.dev
- manual `npm outdated` + CVE grep

## Features
- Append-only JSONL ledger: every pin, reason, bump, rejection and rollback is a durable event with a replayable history
- Reason-per-pin enforcement: `depledger pin add <pkg> --reason "..."`, and an audit rule that flags every unexplained pin
- Normalized scanners for package.json/package-lock.json, pnpm-lock, requirements.txt and poetry.lock
- Risk score with explicit, testable weights: semver distance, CVE severity, changelog breaking-entry count, pin age, and whether the package is covered by tests
- CVE + advisory feed via OSV.dev with a local on-disk cache and a `--offline` fixture mode (no key, no paid service)
- Changelog diff engine that classifies entries between two versions as breaking / feat / fix / security and summarizes them next to the diff
- One-click `depledger bump <pkg> --to <ver>`: dry-run plan with digest, then two-phase apply that runs install + your test command and auto-restores manifest and ledger on failure
- `depledger audit --ci` policy gate with exit codes (unexplained pin, critical CVE older than N days, risk above threshold)
- Read-only local web viewer of ledger history, risk bands and changelog diffs — zero cloud, zero build step
- Multi-ecosystem adapter interface so pip/Cargo/Go backends can be added without touching core logic
- Everything is scriptable: `depledger --json` on every command for use by editors, CI or other tools

## Stack
TypeScript + Node 20 (ESM), vitest, commander CLI, append-only JSONL store with a derived in-memory index (no native deps), node:http static viewer, dependency-cruiser for layer enforcement; network adapters (npm registry, OSV.dev) are optional and fully cacheable/offline

## Becoming a plugin
Core lives in `src/core` as a pure library with zero DOM, zero `vscode`, zero filesystem-global imports — enforced by a dependency-cruiser rule and a test that fails if core ever imports an editor or browser API. Both the CLI and the web viewer are thin shells over the same `Ledger`/`Planner`/`RiskScorer` API. The VS Code extension is therefore ~200 lines: it spawns `depledger --json <cmd>` as a long-lived subprocess, parses newline-delimited JSON events, and renders them in a webview + code lens on pinned lines; any other host (JetBrains, Neovim, a CI bot) can do the same by speaking that JSON protocol.

## Steps
- [x] 1. Scaffold the repo: `npm init -y`, TypeScript ESM, vitest, eslint, tsconfig, and `src/core` / `src/cli` / `src/web` layout with a passing smoke test plus `npm test` and `npm run lint` scripts — verify with `npm test && npm run lint`.
- [x] 2. Implement the append-only ledger store (JSONL events + derived index) with add/replay/serialize and schema validation — verify with `npx vitest run test/ledger.test.ts` including a corrupt-line case.
- [x] 3. Write manifest scanners for package.json + package-lock.json and requirements.txt / poetry.lock that emit normalized pins — verify with `npx vitest run test/scanners.test.ts` against committed fixtures.
- [x] 4. Add registry and OSV advisory adapters behind a `DataSource` interface with an on-disk cache and `--offline` fixture mode — verify with `npx vitest run test/adapters.test.ts` (no live network in tests).
- [x] 5. Build the changelog diff engine: fetch or read CHANGELOG / compare data between two versions and classify entries as breaking / feat / fix / security — verify with `npx vitest run test/changelog.test.ts`.
- [x] 6. Implement the risk scorer with explicit weights (semver distance, CVE severity, breaking-entry count, pin age, test coverage of the package) and band thresholds — verify with `npx vitest run test/risk.test.ts` asserting a major bump with a CVE and breaking entries strictly outscores a stale patch bump.
- [x] 7. Add reason capture: `depledger pin add <pkg> --reason "..."` plus a lint rule that flags every pin lacking a reason — verify with `npx vitest run test/reasons.test.ts` and a CLI smoke run.
- [x] 8. Build `depledger report` rendering a markdown and HTML table of pins, reasons, age, CVEs and risk band — verify with `npx vitest run test/report.test.ts` snapshot assertions.
- [x] 9. Implement the bump planner: `depledger bump <pkg> --to <ver> --dry-run` writes a plan file containing the diff, risk band, changelog summary and rollback command — verify with `npx vitest run test/planner.test.ts` (stable plan digest).
- [x] 10. Implement two-phase apply: `--apply` requires a matching plan digest, runs install plus the configured test command, and auto-restores manifest and ledger on failure — verify with `npx vitest run test/apply.test.ts` proving a dry-run never mutates and a failing test triggers rollback.
- [x] 11. Add `depledger audit --ci` policy gate (unexplained pin, critical CVE older than N days, risk above threshold) with distinct exit codes — verify with `npx vitest run test/audit.test.ts`.
- [x] 12. Build the read-only local viewer: a `node:http` server rendering ledger history, risk bands and changelog diffs straight from the JSONL store — verify with `npm run serve & sleep 1 && curl -s localhost:4310 | grep -i depledger`.
- [x] 13. Fix `.dependency-cruiser.cjs` rule `core-no-dom-modules` to use `to.dependencyTypesNot: ['npm','npm-dev','local-module']` (or a comprehensive `to.pathNot` regex covering resolved relative paths under `src/core/` and bare Node builtins), then verify with `npx depcruise src/core` exiting 0 with no forbidden violations
- [x] 14. Write `test/layering.test.ts` that programmatically calls `cruise()` from dependency-cruiser over `src/core`, asserts zero violations of the `core-no-dom-modules` rule, and also asserts that no module in `src/core` resolves to a `vscode` or DOM import — verify with `npx vitest run test/layering.test.ts`
- [x] 15. Create the VS Code extension scaffold under `src/extension/`: `extension.ts` (~200 lines) that spawns `depledger --json` as a subprocess, parses NDJSON events, registers commands (`depledger.report`, `depledger.audit`, `depledger.bump`), and renders results in a webview panel; add `src/extension/package.json` with `main`, `engines.vscode`, `activationEvents`, and `contributes.commands`; add esbuild bundling config — verify with `npx tsc --noEmit -p src/extension/tsconfig.json`
- [ ] 16. Add `npm run package` script that bundles the extension with esbuild and produces a `.vsix` (via `vsce package` or manual zip), ensure `.gitignore` excludes `*.vsix`, then verify end-to-end with `npx depcruise src/core && npm run package`
- [ ] 17. Write the README: quickstart, offline mode, ledger format, policy config, and step-by-step instructions for wrapping the core as a CLI, VS Code extension or other plugin — verify with `npm test && node scripts/check-readme.mjs`.
