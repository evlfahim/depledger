# DepLedger

A local-first dependency ledger that records *why* every pin exists, how risky a bump is, and then applies the bump with verification and automatic rollback — so decisions carry their reasoning instead of arriving as a bare PR diff.

![DepLedger desktop viewer](docs/screenshots/desktop.png)
![DepLedger mobile viewer](docs/screenshots/mobile.png)

## Why DepLedger?

Renovate and Dependabot open PRs with a bare diff. `npm audit` tells you a CVE
exists but not whether the fix is safe. DepLedger keeps the *reason* and the
*risk* attached to every pin, and only applies a bump after a digest-stamped
plan passes install + your test command — rolling itself back on failure.

| | Renovate / Dependabot | npm audit / pip-audit | socket.dev | `npm outdated` + grep | **DepLedger** |
| --- | --- | --- | --- | --- | --- |
| Records *why* a pin exists | ✗ | ✗ | ✗ | ✗ | ✓ reason-per-pin, enforced |
| Risk score with explicit weights | ✗ (version range only) | ✗ (severity only) | partial | ✗ | ✓ semver + CVE + changelog + age + coverage |
| Changelog diff classified (breaking/feat/fix/security) | ✗ | ✗ | partial | ✗ | ✓ |
| Applies the bump for you | PR only | ✗ | ✗ | ✗ | ✓ one-click, two-phase |
| Verifies with your test command | CI-dependent | ✗ | ✗ | ✗ | ✓ built in |
| Automatic rollback on failure | ✗ | ✗ | ✗ | ✗ | ✓ manifest + ledger restored |
| Durable, replayable history | PR threads | ✗ | ✗ | ✗ | ✓ append-only JSONL ledger |
| Offline / no keys / no cloud | ✗ | partial | ✗ | ✓ | ✓ `--offline` fixture mode |
| Local-first, zero build step | ✗ | ✓ | ✗ | ✓ | ✓ |

## Features

- **Append-only JSONL ledger** — every pin, reason, bump, rejection and rollback
  is a durable, replayable event.
- **Reason-per-pin enforcement** — `depledger pin add <pkg> --reason "..."`, and
  an audit rule that flags every unexplained pin.
- **Normalized scanners** for package.json / package-lock.json, requirements.txt
  and poetry.lock.
- **Risk score with explicit weights** — semver distance, CVE severity,
  changelog breaking-entry count, pin age, test coverage.
- **CVE + advisory feed via OSV.dev** with an on-disk cache and an `--offline`
  fixture mode (no key, no paid service, no network required).
- **Changelog diff engine** classifying entries between two versions as
  breaking / feat / fix / security.
- **One-click bump** — `depledger bump plan` writes a digest-stamped plan;
  `depledger bump apply` runs install + your test command and auto-restores
  manifest and ledger on failure.
- **`depledger audit --ci`** policy gate with distinct exit codes.
- **Read-only local web viewer** — zero cloud, zero build step.
- **Everything is scriptable** — `--json` on every command emits NDJSON events
  for editors, CI and plugin hosts.

## Quickstart

Install and run — requires Node.js 20+ (developed on Node 22).

```bash
npm install
npm run build          # tsc -> dist/
node dist/src/cli/main.js --help
```

Record why a pin exists, then check the ledger:

```bash
# Record a pin with its reason (the reason is validated before anything is written)
node dist/src/cli/main.js pin add lodash --pin-version 4.17.21 \
  --reason "Transitive of webpack; pinned for reproducible builds"

# Flag every pin lacking a reason (exit 1 when unexplained pins exist)
node dist/src/cli/main.js pin lint

# Render a table of pins, reasons, age, CVEs and risk band
node dist/src/cli/main.js report                          # Markdown to stdout
node dist/src/cli/main.js report --format html --out report.html
```

Plan a bump (dry-run — writes a plan file, never mutates anything):

```bash
node dist/src/cli/main.js bump plan lodash --to 5.0.0 --out plan.json \
  --now 2026-03-01T00:00:00.000Z --verify "npm test"
node dist/src/cli/main.js bump show plan.json   # verifies the digest, exit 1 on mismatch
```

Apply it (two-phase: the plan digest must match, then install + verify run,
with automatic rollback of manifest and ledger on failure):

```bash
node dist/src/cli/main.js bump apply lodash --plan plan.json \
  --plan-digest <digest-from-plan.json> \
  --manifest package.json --install "npm install lodash@5.0.0 --save-exact" \
  --verify "npm test" --apply
```

Gate CI on policy:

```bash
node dist/src/cli/main.js audit --ci \
  --critical-cve-max-age 30 --max-risk 75 \
  --offline test/fixtures/offline-data.json
```

Browse the history in a browser (loopback-only, read-only):

```bash
npm run serve -- --ledger .depledger/ledger.jsonl
# depledger-viewer: serving http://127.0.0.1:4310 (read-only)
```

Global flags: `--json` emits newline-delimited JSON events on every command;
`--ledger <path>` overrides the default `.depledger/ledger.jsonl`.

## Tests

```bash
npm test                # vitest suite (240+ tests, no live network)
npm run lint            # eslint over the whole repo
npm run typecheck       # tsc --noEmit
npx depcruise src/core  # layer enforcement: core must stay DOM/editor-free
```

## Offline mode

All remote lookups go through one `DataSource` interface
(`src/core/adapters.ts`):

```ts
interface DataSource {
  kind: 'registry' | 'osv' | 'offline';
  getPackage(ecosystem, name): Promise<PackageInfo | null>;
  getAdvisories(ecosystem, name, version): Promise<Advisory[]>;
}
```

- `NpmRegistrySource` (`src/core/live.ts`) fetches the npm packument plus
  the time document for publish timestamps, through an injected
  `HttpFetcher` — the module itself never calls global fetch.
- `OsvSource` queries `https://api.osv.dev/v1/query` and normalizes
  advisories (severity band, CVSS score, fixed version, aliases).
- `OfflineDataSource` serves committed JSON fixtures
  (`test/fixtures/offline-data.json` shape) — zero network, zero keys.
  This is what `--offline` mode uses.
- `CachingDataSource` wraps any source with `DiskCache`
  (`src/core/cache.ts`): a directory of JSON envelope files
  (`{ key, storedAt, value }`) with a TTL (default 24h), atomic writes,
  and cached null sentinels so misses are not re-fetched. Cache keys are
  predictable via `packageCacheKey` / `advisoryCacheKey`.

```ts
import { CachingDataSource, DiskCache, NpmRegistrySource } from './src/core/index.ts';

const source = new CachingDataSource(
  new NpmRegistrySource(fetch),
  new DiskCache({ dir: '.depledger/cache' }),
);
const info = await source.getPackage('npm', 'lodash');
```

### Using `--offline` from the CLI

`depledger audit` and the web viewer accept `--offline <fixtures.json>`, which
supplies advisories, latest versions (and, for the viewer, changelogs) from a
committed fixture file — no network, no keys:

```bash
node dist/src/cli/main.js audit --ci --offline test/fixtures/offline-data.json
npm run serve -- --offline test/fixtures/offline-data.json
```

The fixture file has three top-level keys:

```json
{
  "packages": {
    "npm:lodash": { "ecosystem": "npm", "name": "lodash", "latest": "4.17.21", "versions": [ ... ] }
  },
  "advisories": {
    "npm:lodash@4.17.20": [
      { "id": "GHSA-35jh-r3h4-6jhm", "severity": "high", "score": 7.4, "fixedIn": "4.17.20", "published": "2020-08-14T18:00:00Z" }
    ]
  },
  "changelogs": { "lodash": "## 4.17.21\n- fix: ..." }
}
```

Package keys are `"<ecosystem>:<pkg>"` and advisory keys are
`"<ecosystem>:<pkg>@<version>"`; `changelogs` (viewer only) maps bare package
names to changelog markdown text. See `test/fixtures/offline-data.json` for a
complete example.

## Ledger format

The ledger is newline-delimited JSON (one event per line, append-only), stored
at `.depledger/ledger.jsonl` by default. Event kinds: `pin`, `bump`, `reject`,
`rollback`, `note`. Every event has `type`, `ts` (ISO-8601) and `pkg`; optional
fields include `version`, `from`, `to`, `reason`, `ecosystem`, `planDigest` and
`detail`. Unknown fields are rejected so typos never enter the ledger. A `pin`
event may legitimately lack a `reason` — the audit lint rule flags those.

```ts
import { Ledger } from './src/core/ledger.ts';

const ledger = new Ledger();
ledger.addRaw({
  type: 'pin',
  ts: new Date().toISOString(),
  pkg: 'lodash',
  version: '4.17.21',
  reason: 'transitive dep of express',
});
console.log(ledger.toJSONL());
// Replay from disk text, tolerating corrupt lines:
Ledger.fromJSONL(text, { onCorrupt: 'skip' });
```

Example ledger:

```jsonl
{"type":"pin","ts":"2026-01-05T09:00:00.000Z","pkg":"lodash","version":"4.17.20","reason":"Transitive of webpack; pinned for reproducible builds"}
{"type":"bump","ts":"2026-03-01T10:30:00.000Z","pkg":"lodash","from":"4.17.20","to":"4.17.21","planDigest":"4adc4f7fb508ceed67155c06"}
{"type":"rollback","ts":"2026-03-02T08:00:00.000Z","pkg":"lodash","detail":"verify command failed; manifest and ledger restored"}
```

The history is replayable: `Ledger.fromJSONL` rebuilds the derived in-memory
index (current pin per package, bump history, reasons), and corrupt lines are
skipped rather than crashing readers.

## Policy config

`depledger audit` checks three rules and exits with a distinct code per
failure mode:

| Exit code | Meaning |
| --- | --- |
| 0 | clean: no policy violations |
| 1 | usage/IO error (bad policy config, unreadable ledger) |
| 2 | unexplained pin: a pinned package carries no reason |
| 3 | stale critical CVE: a critical advisory older than N days |
| 4 | risk above threshold: a pin's risk score exceeds the policy limit |

When several rules fail, the highest-severity code wins (2 < 3 < 4) and every
violation is still reported, so one run explains everything. Without `--ci`
the command exits 1 on any violation (conventional); with `--ci` it keeps the
distinct policy codes above.

Policy comes from a JSON file (`--policy policy.json`) and/or CLI flags;
unknown keys are rejected so typos never silently weaken the gate:

```json
{
  "criticalCveMaxAgeDays": 30,
  "maxRiskScore": 75,
  "minReasonLength": 8,
  "flagWeakReasons": false,
  "reasonsOnly": false
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `criticalCveMaxAgeDays` | 30 | A critical advisory older than this many days is a violation (0 flags every critical advisory). |
| `maxRiskScore` | 75 | Maximum acceptable risk score per pin (0..100; 75 is the "critical" band threshold). |
| `minReasonLength` | 8 | Minimum meaningful reason length for the unexplained-pin rule. |
| `flagWeakReasons` | false | When true, weak reasons (present but shorter than `minReasonLength`) also count as unexplained pins. |
| `reasonsOnly` | false | When true, only the reason rule runs (fast pre-commit check; no advisory or risk lookups). |

```bash
node dist/src/cli/main.js audit --ci --policy policy.json
node dist/src/cli/main.js audit --ci --reasons-only          # fast pre-commit check
node dist/src/cli/main.js --json audit --ci                  # NDJSON: { type: "audit", clean, exitCode, policy, violations }
```

The core `runAudit(ledger, policy, facts)` is pure: advisory lookups, latest
versions and test coverage arrive as injected callbacks, so the same gate
works offline, from a cache, or live.

## Architecture

```
src/core      pure library (no DOM, no editor APIs, no global filesystem access)
src/cli       thin CLI shell over the core
src/web       read-only local viewer shell (node:http, zero build step)
src/extension VS Code extension scaffold (spawns `depledger --json`, renders webviews)
test/         vitest tests
```

`src/core` is the shared kernel: the CLI, the web viewer and plugin hosts all
speak the same `Ledger` / `Planner` / `RiskScorer` API. Layering is enforced
with dependency-cruiser (`.dependency-cruiser.cjs`, rule `core-no-dom-modules`)
and `test/layering.test.ts`, which fails if `src/core` ever imports an editor
or browser API.

Detailed per-module API documentation (scanners, changelog diff engine, risk
scorer, reason capture, reports, bump planner and two-phase apply) lives in
[`docs/core-api.md`](docs/core-api.md).

## Wrapping the core as a CLI, VS Code extension or other plugin

The core is a pure library with zero DOM, zero `vscode` and zero global
filesystem imports — enforced by a dependency-cruiser rule and
`test/layering.test.ts`. Both the CLI and the web viewer are thin shells over
the same `Ledger` / `Planner` / `RiskScorer` API. There are two supported ways
to build a host on top of it:

1. **In-process** — import `src/core` directly (Node hosts, scripts, tests).
2. **Out-of-process via the NDJSON protocol** — spawn the CLI with `--json`
   and parse newline-delimited JSON events (editors, CI bots, any language).

### Option A: wrap the core in-process

```ts
import { Ledger, buildPlan, scoreRisk, runAudit } from './src/core/index.ts';
import { readFileSync } from 'node:fs';

const ledger = Ledger.fromJSONL(readFileSync('.depledger/ledger.jsonl', 'utf8'));
const verdict = runAudit(ledger, { maxRiskScore: 75 }, {
  advisoriesFor: () => [],
  latestFor: () => '4.17.21',
  coveredByTests: () => false,
});
console.log(verdict.clean, verdict.violations);
```

Every core entry point is pure or dependency-injected (advisories, latest
versions, changelog text and command runners are callbacks), so a host can
wire it to live network, disk cache or offline fixtures without touching core
logic. Multi-ecosystem support works the same way: implement the `DataSource`
/ scanner interface for pip, Cargo or Go and the core never changes.

### Option B: speak the NDJSON protocol (any host)

Every command supports `--json`, which emits newline-delimited JSON events —
one object per line, each with a `type` field:

```bash
node dist/src/cli/main.js --json report
node dist/src/cli/main.js --json audit --ci
node dist/src/cli/main.js --json pin add lodash --pin-version 4.17.21 --reason "..."
```

- `report` emits one row object per pinned package plus a terminal event.
- `audit` emits one `{ type: "audit", clean, exitCode, policy, violations }`.
- Errors emit `{ type: "error", message }` and a non-zero exit code.

A host in any language can therefore drive DepLedger by spawning the process
and reading lines from stdout. This is exactly how the VS Code extension works.

### The VS Code extension

`src/extension/` contains the extension scaffold (~250 lines). It never
imports the core directly — it spawns the CLI with `--json`, parses the
newline-delimited JSON events, and renders them in webview panels. Commands:
`depledger.report`, `depledger.audit`, `depledger.bump`.

```bash
npx tsc --noEmit -p src/extension/tsconfig.json   # type-check
node scripts/build-extension.mjs                  # esbuild bundle -> src/extension/dist/extension.js
npm run package                                   # bundle + produce release/depledger-vscode-<version>.vsix
```

`npm run package` (`scripts/package-extension.mjs`) bundles the extension with
esbuild, then assembles a valid `.vsix` (a zip containing `extension/` plus
`[Content_Types].xml`) in `release/` using fflate — no `vsce` or native deps
required. Install it with
`code --install-extension release/depledger-vscode-0.1.0.vsix`. The `release/`
folder and `*.vsix` files are gitignored.

Point the `depledger.cliPath` setting at your CLI script (default resolves to
the repo's `dist/src/cli/main.js`).

### Wrapping it for another host (JetBrains, Neovim, a CI bot)

1. Build the CLI once: `npm run build`.
2. Spawn `node <path-to-cli> --json <command> [args]` as a subprocess.
3. Read stdout line by line; each line is one JSON event (`JSON.parse` per
   line). Stop at process exit and check the exit code (audit codes 0/1/2/3/4
   are documented above).
4. Render the events in your UI — or ignore the UI entirely and consume the
   events in a pipeline, e.g. `depledger --json audit --ci | jq .violations`.

No core imports, no shared runtime, no protocol versioning headaches: the
NDJSON event shapes are the stable contract.

## Development

```bash
npm test                # vitest suite (240+ tests, no live network)
npm run lint            # eslint over the whole repo
npm run typecheck       # tsc --noEmit
npx depcruise src/core  # layer enforcement: core must stay DOM/editor-free
npm run serve           # read-only local viewer at http://127.0.0.1:4310
node scripts/check-readme.mjs  # README structure check
```

## License

MIT