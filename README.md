# DepLedger

A local-first dependency ledger that records *why* every pin exists, what changed
since, how risky a bump is, and then applies the bump with verification and
automatic rollback — so decisions carry their reasoning instead of arriving as a
bare PR diff.

Better than Renovate/Dependabot PRs by keeping the reason and risk attached
instead of a bare diff.

## Status

Step 1 (scaffold), step 2 (ledger store), step 3 (manifest scanners),
step 4 (data source adapters), step 5 (changelog diff engine), step 6
(risk scorer), step 7 (reason capture), step 8 (report rendering),
step 9 (bump planner), step 10 (two-phase apply) and step 11 (audit
policy gate) are
complete: TypeScript ESM
project with vitest, eslint, the `src/core` / `src/cli` / `src/web`
layout, the append-only JSONL ledger store (`src/core/ledger.ts`),
normalized manifest scanners (`src/core/scanners.ts`) for package.json,
package-lock.json, requirements.txt and poetry.lock, registry/OSV
adapters with an on-disk cache and offline fixture mode
(`src/core/adapters.ts`, `src/core/live.ts`, `src/core/cache.ts`,
`src/core/caching.ts`), the changelog diff engine
(`src/core/changelog.ts`), the risk scorer (`src/core/risk.ts`),
reason capture with lint (`src/core/reasons.ts`), report rendering in
Markdown and HTML (`src/core/report.ts`), the bump planner with a stable
plan digest (`src/core/planner.ts`), two-phase apply with digest gate and
auto-rollback (`src/core/apply.ts`) and the `audit --ci` policy gate with
distinct exit codes (`src/core/audit.ts`).
The local viewer lands in step 12; the VS Code wrapper follows in step 13.

## Data sources, cache and offline mode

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

## Manifest scanners

Scanners are pure functions: strings in, normalized `Pin[]` out (no
filesystem access in `src/core`). Each pin carries `ecosystem` (`npm` |
`pypi`), `name` (lowercased for npm, PEP 503-normalized for pypi),
`version` (exact or null), `range` (declared spec or null), `source`
(`declared` | `locked` | `resolved`), `dev` and the source `file`.

```ts
import { scanManifest, mergePins } from './src/core/scanners.ts';

const declared = scanManifest('package.json', pkgJsonText);
const locked = scanManifest('package-lock.json', lockText);
const pins = mergePins(declared, locked); // locked versions win, ranges attached
```

- `scanPackageJson` — dependencies, devDependencies, optionalDependencies,
  peerDependencies (declared ranges only).
- `scanPackageLock` — lockfileVersion 2/3 `packages` map, with a fallback to
  the v1 `dependencies` tree; skips workspace links and the root entry.
- `scanRequirementsTxt` — `==` exact pins, extras and environment markers
  stripped, comments/`-r` includes skipped; `>=`/`~=` kept as declared ranges.
- `scanPoetryLock` — one pin per `[[package]]` entry via a minimal built-in
  TOML reader (`src/core/toml.ts`); handles Poetry 1.x string categories and
  2.x `category.main` arrays.

## Changelog diff engine

`src/core/changelog.ts` turns the gap between two versions into a
classified summary — breaking / security / feat / fix / other — so risk
scoring and reports never have to read raw changelog text.

```ts
import {
  parseChangelog, diffChangelog, changelogDiff,
  OfflineChangelogSource, HttpChangelogSource,
} from './src/core/changelog.ts';

const releases = parseChangelog(changelogText); // Keep-a-Changelog markdown
const diff = diffChangelog(releases, '1.4.2', '2.0.0');
// diff.counts: { breaking, security, feat, fix, other }
// diff.breaking / diff.security: entry texts; diff.summary: one-liner
```

- `classifyEntry` recognizes conventional-commit prefixes (`feat:`,
  `fix(scope):`, `feat!:`) plus keyword heuristics; breaking outranks
  security, which outranks feat/fix.
- `diffChangelog` selects releases in the open-closed interval
  `(from, to]`, newest first, and ignores unparseable versions.
- `parseGitHubCompare` classifies commit subjects from a GitHub compare
  API response as a fallback when no CHANGELOG exists.
- `ChangelogSource` is the pluggable text source: `OfflineChangelogSource`
  serves in-memory fixtures (zero network), `HttpChangelogSource` fetches
  raw changelog text through an injected fetcher (404 → null).
- `changelogDiff(source, ecosystem, name, from, to)` is the end-to-end
  helper: fetch → parse → diff, or `null` when no changelog is available.

## Risk scorer

`src/core/risk.ts` turns the facts about a proposed bump into a single
0..100 score with named bands, using explicit, exported weights:

| Factor | Default weight | Normalization |
| --- | --- | --- |
| Semver distance | 0.30 | patch 0.2, minor 0.5, prerelease 0.8, major 1.0 |
| CVE severity | 0.30 | worst advisory: critical 1.0, high 0.75, moderate 0.5, low 0.25, unknown 0.1 |
| Breaking changelog entries | 0.25 | count / 5, saturating at 1.0 |
| Pin age | 0.15 | days / 365, saturating at 1.0 |
| Test coverage relief | −0.20 | fraction of the gross score subtracted when the package is covered by tests |

Bands (default thresholds): `low` < 25 ≤ `moderate` < 50 ≤ `high` < 75 ≤
`critical`.

```ts
import { scoreRisk, DEFAULT_RISK_WEIGHTS } from './src/core/risk.ts';

const assessment = scoreRisk({
  from: '4.17.10', to: '5.0.0',
  advisories,            // Advisory[] from a DataSource
  breakingCount: 6,      // from a changelog diff (0 when unknown)
  pinAgeDays: 400,
  coveredByTests: false,
});
// assessment.score: 0..100, .band: 'low'|'moderate'|'high'|'critical',
// .breakdown: per-factor contributions, .rationale: one-line explanation
```

- Weights and bands are parameters with exported defaults
  (`DEFAULT_RISK_WEIGHTS`, `DEFAULT_RISK_BANDS`); `validateWeights`
  rejects anything outside [0, 1].
- `scoreRiskFromDiff` pulls the breaking count straight from a
  `ChangelogDiff`; a missing changelog counts as zero breaking entries.
- The score is clamped to [0, 100] and rounded to one decimal.

## Reason capture

Every pin should carry a reason. `src/core/reasons.ts` enforces this:

```ts
import { recordPin, lintReasons, assertValidReason } from './src/core/reasons.ts';

recordPin({ pkg: 'lodash', version: '4.17.21', reason: 'transitive of webpack' });
// -> a `pin` ledger event with the reason attached

const result = lintReasons(ledger, { minLength: 8 });
// result.findings: [{ kind: 'missing-reason' | 'weak-reason', pkg, version, message }]
// result.hasUnexplainedPins: true when any pin lacks a meaningful reason
```

- `assertValidReason` rejects reasons shorter than `minLength` (default 8
  chars) with a `ReasonError`, so a bad reason never touches the ledger.
- `lintReasons` flags two finding kinds: `missing-reason` (a pin event with
  no reason) and `weak-reason` (a reason shorter than the minimum).

### CLI

```bash
npm run build
node dist/src/cli/main.js pin add lodash --pin-version 4.17.21 \
  --reason "Transitive of webpack; pinned for reproducible builds"
node dist/src/cli/main.js pin lint          # exit 1 when unexplained pins exist
```

- `pin add <pkg> --pin-version <ver> --reason <text>` appends a `pin` event
  (optional `--ecosystem`, `--ts`); the reason is validated before anything
  is written.
- `pin lint [--min-length N]` prints one line per finding and exits 1 when
  any pin is unexplained — ready to use as a CI gate.
- Global `--json` emits newline-delimited JSON events (pin events, findings
  or `{ type: 'error', message }`) for editors, CI and plugin hosts;
  `--ledger <path>` overrides the default `.depledger/ledger.jsonl`.

## Reports

`src/core/report.ts` renders the ledger as a table of pins, reasons, pin
age, CVEs and risk band — in Markdown and HTML:

```ts
import { renderReport } from './src/core/report.ts';

const report = renderReport(ledger, {
  now: '2026-03-01T00:00:00.000Z',          // required: reproducible ages
  advisoriesFor: (pkg, version) => [...],   // optional advisory lookup
  latestFor: (pkg) => '5.0.0',              // optional latest-version lookup
  coveredByTests: (pkg) => true,            // optional coverage relief
});
report.markdown; // Markdown table
report.html;     // standalone HTML document (no scripts, no external assets)
```

- Rows are built from the ledger index: only pinned packages appear, sorted
  by name. Unexplained pins render as `_unexplained_` / `<em>unexplained</em>`.
- Risk per row comes from the shared `scoreRisk` scorer (bump distance to the
  latest known version, CVE severity, pin age, test-coverage relief).

### CLI

```bash
node dist/src/cli/main.js report                          # Markdown to stdout
node dist/src/cli/main.js report --format html --out report.html
node dist/src/cli/main.js --json report                   # NDJSON rows
```

- `--format markdown|html|json` (default `markdown`), `--out <path>` writes
  to a file, `--now <iso>` pins the age reference timestamp.

## Bump planner

`src/core/planner.ts` turns a proposed bump into a durable plan file with a
stable digest, so the later `--apply` (step 10) can prove it is executing
exactly the plan that was reviewed:

```ts
import { buildPlan, serializePlan, verifyPlanDigest } from './src/core/planner.ts';

const plan = buildPlan(ledger, {
  pkg: 'lodash',
  to: '5.0.0',
  now: '2026-03-01T00:00:00.000Z',   // recorded as createdAt
  advisories: [...],                  // optional, from a DataSource
  changelog: diffChangelog(...),      // optional ChangelogDiff
  verifyCommand: 'npm test',          // optional
});
plan.diff;            // { pkg, ecosystem, from, to, bump }
plan.risk;            // full RiskAssessment (score, band, rationale)
plan.changelog;       // summary + breaking/security entries, or null
plan.rollbackCommand; // e.g. "npm install lodash@4.17.20 --save-exact"
plan.planDigest;      // stable digest over canonical plan content
```

- The digest is computed over the canonical JSON of the plan with the
  volatile fields (`createdAt`, `planDigest`) excluded, so identical inputs
  always produce the identical digest.
- `buildPlan` refuses unknown packages, invalid semver, no-op bumps and
  downgrades (throw `PlanError`); downgrades are rollbacks, not bumps.
- `bumpEventFromPlan(plan, ts)` builds the ledger `bump` event carrying the
  plan digest, tying every applied bump back to its plan.

### CLI

```bash
node dist/src/cli/main.js bump plan lodash --to 5.0.0 --out plan.json \
  --now 2026-03-01T00:00:00.000Z --verify "npm test"
node dist/src/cli/main.js bump show plan.json     # verifies the digest, exit 1 on mismatch
```

- `bump plan` is a dry-run: it writes the plan file and never mutates the
  ledger. `--changelog <path>` feeds a CHANGELOG markdown file into the
  summary; `--ecosystem pypi` switches the default rollback command to
  `pip install <pkg>==<from>`.

## Two-phase apply

`src/core/apply.ts` implements the second half of the bump workflow. Phase 1
(`bump plan`) writes a digest-stamped plan and never mutates anything;
phase 2 (`bump apply`) refuses to run unless the plan's digest is intact and
matches the request, then runs install + verify and auto-restores on failure:

```bash
node dist/src/cli/main.js bump apply lodash --plan plan.json \
  --plan-digest 4adc4f7fb508ceed67155c06 \
  --manifest package.json --install "npm install lodash@4.17.21 --save-exact" \
  --verify "npm test" --apply
```

- Without `--apply` the command is a dry-run: it runs the digest gate and
  reports the outcome but never writes the ledger.
- On success the ledger gains a `bump` event carrying the plan digest.
- If install or the verify command fails, the manifest and ledger are
  restored from the pre-apply snapshot and a `rollback` event is appended so
  the history explains the revert; the CLI exits 1.
- `--plan-digest <digest>` pins the expected digest; a mismatch (or a
  hand-edited plan whose content no longer hashes to its recorded digest)
  aborts before any command runs.
- The core `applyPlan(input)` is pure: the caller supplies the manifest and
  ledger bytes plus a `CommandRunner`; tests inject scripted runners, so the
  rollback logic is fully covered without touching a real shell.

## Audit policy gate (`audit --ci`)

`src/core/audit.ts` implements the CI policy gate. `depledger audit` checks
three rules and exits with a distinct code per failure mode:

| Exit code | Meaning |
| --- | --- |
| 0 | clean: no policy violations |
| 1 | usage/IO error (bad policy config, unreadable ledger) |
| 2 | unexplained pin: a pinned package carries no reason |
| 3 | stale critical CVE: a critical advisory older than N days |
| 4 | risk above threshold: a pin's risk score exceeds the policy limit |

When several rules fail, the highest-severity code wins (2 < 3 < 4) and every
violation is still reported, so one run explains everything.

```bash
node dist/src/cli/main.js audit --ci \
  --critical-cve-max-age 30 --max-risk 75 \
  --offline test/fixtures/offline-data.json
```

- Policy comes from a JSON file (`--policy policy.json`) and/or CLI flags;
  unknown keys are rejected so typos never silently weaken the gate.
  Defaults: `criticalCveMaxAgeDays: 30`, `maxRiskScore: 75`,
  `minReasonLength: 8`, `flagWeakReasons: false`, `reasonsOnly: false`.
- `--reasons-only` runs just the reason rule (fast pre-commit check).
- `--offline <fixtures.json>` supplies advisories and latest versions from
  committed fixtures — no network.
- Without `--ci` the command exits 1 on any violation (conventional);
  with `--ci` it keeps the distinct policy codes above. Usage/IO errors
  always map to 1, even in `--ci` mode.
- `--json` emits one NDJSON object: `{ type: "audit", clean, exitCode,
  policy, violations }` — scriptable for editors, CI bots and plugin hosts.
- The core `runAudit(ledger, policy, facts)` is pure: advisory lookups,
  latest versions and test coverage arrive as injected callbacks, so the
  same gate works offline, from a cache, or live.

## Read-only local viewer

`src/web/viewer.ts` is a `node:http` server that renders ledger history,
risk bands and changelog diffs straight from the JSONL store — zero cloud,
zero build step, loopback-only. The page is server-rendered HTML with
inline CSS and no scripts; all data shaping happens in the pure
`buildViewerModel(ledger, facts)` function, so the viewer reuses the same
core modules (Ledger, risk scorer, changelog diff engine) as the CLI.

```bash
npm run serve -- --ledger .depledger/ledger.jsonl
# depledger-viewer: serving http://127.0.0.1:4310 (read-only)
```

- `--port <n>` / `--host <h>` override the bind (default `127.0.0.1:4310`).
- `--offline <fixtures.json>` supplies advisories, latest versions and
  changelogs from a fixture file (keys: `packages`, `advisories`,
  `changelogs`) — no network.
- The ledger is re-read on every request, so appends show up on refresh.
- Read-only by construction: non-GET requests get 405; corrupt ledger
  lines are skipped so the page always renders.

## Ledger format

The ledger is newline-delimited JSON (one event per line, append-only).
Event kinds: `pin`, `bump`, `reject`, `rollback`, `note`. Every event has
`type`, `ts` (ISO-8601) and `pkg`; optional fields include `version`,
`from`, `to`, `reason`, `ecosystem`, `planDigest` and `detail`. Unknown
fields are rejected so typos never enter the ledger. A `pin` event may
legitimately lack a `reason` — the audit lint rule (step 7) flags those.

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

## Requirements

- Node.js 20+ (developed on Node 22)

## Getting started

```bash
npm install
npm test        # run the vitest suite
npm run lint    # eslint over the whole repo
npm run typecheck
```

Run the CLI shell directly from source:

```bash
npm run cli -- --help
```

## Layout

```
src/core      pure library (no DOM, no editor APIs, no global filesystem access)
src/cli       thin CLI shell over the core
src/web       read-only local viewer shell (node:http, zero build step)
src/extension VS Code extension scaffold (spawns `depledger --json`, renders webviews)
test/         vitest tests
```

`src/core` is the shared kernel: the CLI, the web viewer and future plugin
hosts (VS Code, CI bots) all speak the same `Ledger`/`Planner`/`RiskScorer`
API. Layering is enforced later with dependency-cruiser.

## VS Code extension (scaffold)

`src/extension/` contains the extension scaffold. It never imports the core
directly — it spawns the CLI with `--json`, parses the newline-delimited JSON
events, and renders them in webview panels. Commands: `depledger.report`,
`depledger.audit`, `depledger.bump`.

```bash
npx tsc --noEmit -p src/extension/tsconfig.json   # type-check
node scripts/build-extension.mjs                  # esbuild bundle -> src/extension/dist/extension.js
npm run package                                   # bundle + produce release/depledger-vscode-<version>.vsix
```

`npm run package` (`scripts/package-extension.mjs`) bundles the extension with
esbuild, then assembles a valid `.vsix` (a zip containing `extension/` plus
`[Content_Types].xml`) in `release/` using fflate — no `vsce` or native deps
required. Install it with `code --install-extension release/depledger-vscode-0.1.0.vsix`.
The `release/` folder and `*.vsix` files are gitignored.

Point the `depledger.cliPath` setting at your CLI script (default resolves to
the repo's `dist/src/cli/main.js`).

## License

MIT