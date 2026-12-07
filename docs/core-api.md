# DepLedger core API reference

Detailed documentation of the `src/core` library modules. The core is a pure
library (no DOM, no editor APIs, no global filesystem access) — see the
[README](../README.md) for the quickstart, offline mode, ledger format, policy
config and plugin-wrapping guide.

## Manifest scanners

Scanners are pure functions: strings in, normalized `Pin[]` out (no filesystem
access in `src/core`). Each pin carries `ecosystem` (`npm` | `pypi`), `name`
(lowercased for npm, PEP 503-normalized for pypi), `version` (exact or null),
`range` (declared spec or null), `source` (`declared` | `locked` | `resolved`),
`dev` and the source `file`.

```ts
import { scanManifest, mergePins } from '../src/core/scanners.ts';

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

`src/core/changelog.ts` turns the gap between two versions into a classified
summary — breaking / security / feat / fix / other — so risk scoring and
reports never have to read raw changelog text.

```ts
import {
  parseChangelog, diffChangelog, changelogDiff,
  OfflineChangelogSource, HttpChangelogSource,
} from '../src/core/changelog.ts';

const releases = parseChangelog(changelogText); // Keep-a-Changelog markdown
const diff = diffChangelog(releases, '1.4.2', '2.0.0');
// diff.counts: { breaking, security, feat, fix, other }
// diff.breaking / diff.security: entry texts; diff.summary: one-liner
```

- `classifyEntry` recognizes conventional-commit prefixes (`feat:`,
  `fix(scope):`, `feat!:`) plus keyword heuristics; breaking outranks
  security, which outranks feat/fix.
- `diffChangelog` selects releases in the open-closed interval `(from, to]`,
  newest first, and ignores unparseable versions.
- `parseGitHubCompare` classifies commit subjects from a GitHub compare API
  response as a fallback when no CHANGELOG exists.
- `ChangelogSource` is the pluggable text source: `OfflineChangelogSource`
  serves in-memory fixtures (zero network), `HttpChangelogSource` fetches raw
  changelog text through an injected fetcher (404 → null).
- `changelogDiff(source, ecosystem, name, from, to)` is the end-to-end helper:
  fetch → parse → diff, or `null` when no changelog is available.

## Risk scorer

`src/core/risk.ts` turns the facts about a proposed bump into a single 0..100
score with named bands, using explicit, exported weights:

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
import { scoreRisk, DEFAULT_RISK_WEIGHTS } from '../src/core/risk.ts';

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
  (`DEFAULT_RISK_WEIGHTS`, `DEFAULT_RISK_BANDS`); `validateWeights` rejects
  anything outside [0, 1].
- `scoreRiskFromDiff` pulls the breaking count straight from a
  `ChangelogDiff`; a missing changelog counts as zero breaking entries.
- The score is clamped to [0, 100] and rounded to one decimal.

## Reason capture

Every pin should carry a reason. `src/core/reasons.ts` enforces this:

```ts
import { recordPin, lintReasons, assertValidReason } from '../src/core/reasons.ts';

recordPin({ pkg: 'lodash', version: '4.17.21', reason: 'transitive of webpack' });
// -> a `pin` ledger event with the reason attached

const result = lintReasons(ledger, { minLength: 8 });
// result.findings: [{ kind: 'missing-reason' | 'weak-reason', pkg, version, message }]
// result.hasUnexplainedPins: true when any pin lacks a meaningful reason
```

- `assertValidReason` rejects reasons shorter than `minLength` (default 8
  chars) with a `ReasonError`, so a bad reason never touches the ledger.
- `lintReasons` flags two finding kinds: `missing-reason` (a pin event with no
  reason) and `weak-reason` (a reason shorter than the minimum).

## Reports

`src/core/report.ts` renders the ledger as a table of pins, reasons, pin age,
CVEs and risk band — in Markdown and HTML:

```ts
import { renderReport } from '../src/core/report.ts';

const report = renderReport(ledger, {
  now: '2026-03-01T00:00:00.000Z',          // required: reproducible ages
  advisoriesFor: (pkg, version) => [...],   // optional advisory lookup
  latestFor: (pkg) => '5.0.0',              // optional latest-version lookup
  coveredByTests: (pkg) => true,            // optional coverage relief
});
report.markdown; // Markdown table
report.html;     // standalone HTML document (no scripts, no external assets)
```

- Rows are built from the ledger index: only pinned packages appear, sorted by
  name. Unexplained pins render as `_unexplained_` / `<em>unexplained</em>`.
- Risk per row comes from the shared `scoreRisk` scorer (bump distance to the
  latest known version, CVE severity, pin age, test-coverage relief).

## Bump planner and two-phase apply

`src/core/planner.ts` turns a proposed bump into a durable plan file with a
stable digest, so `bump apply` can prove it is executing exactly the plan that
was reviewed:

```ts
import { buildPlan, serializePlan, verifyPlanDigest } from '../src/core/planner.ts';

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

- The digest is computed over the canonical JSON of the plan with the volatile
  fields (`createdAt`, `planDigest`) excluded, so identical inputs always
  produce the identical digest.
- `buildPlan` refuses unknown packages, invalid semver, no-op bumps and
  downgrades (throw `PlanError`); downgrades are rollbacks, not bumps.
- `bumpEventFromPlan(plan, ts)` builds the ledger `bump` event carrying the
  plan digest, tying every applied bump back to its plan.

`src/core/apply.ts` implements the second half. Phase 1 (`bump plan`) writes a
digest-stamped plan and never mutates anything; phase 2 (`bump apply`) refuses
to run unless the plan's digest is intact and matches the request, then runs
install + verify and auto-restores on failure:

- Without `--apply` the command is a dry-run: it runs the digest gate and
  reports the outcome but never writes the ledger.
- On success the ledger gains a `bump` event carrying the plan digest.
- If install or the verify command fails, the manifest and ledger are restored
  from the pre-apply snapshot and a `rollback` event is appended so the
  history explains the revert; the CLI exits 1.
- `--plan-digest <digest>` pins the expected digest; a mismatch (or a
  hand-edited plan whose content no longer hashes to its recorded digest)
  aborts before any command runs.
- The core `applyPlan(input)` is pure: the caller supplies the manifest and
  ledger bytes plus a `CommandRunner`; tests inject scripted runners, so the
  rollback logic is fully covered without touching a real shell.