# DepLedger

A local-first dependency ledger that records *why* every pin exists, what changed
since, how risky a bump is, and then applies the bump with verification and
automatic rollback — so decisions carry their reasoning instead of arriving as a
bare PR diff.

Better than Renovate/Dependabot PRs by keeping the reason and risk attached
instead of a bare diff.

## Status

Step 1 (scaffold) and step 2 (ledger store) are complete: TypeScript ESM
project with vitest, eslint, the `src/core` / `src/cli` / `src/web` layout,
and the append-only JSONL ledger store (`src/core/ledger.ts`) with schema
validation, replay, corrupt-line handling and a derived per-package index.
Scanners, risk scoring, bump planner, audit gate and viewer land in
subsequent steps.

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
src/core   pure library (no DOM, no editor APIs, no global filesystem access)
src/cli    thin CLI shell over the core
src/web    read-only local viewer shell (node:http, zero build step)
test/      vitest tests
```

`src/core` is the shared kernel: the CLI, the web viewer and future plugin
hosts (VS Code, CI bots) all speak the same `Ledger`/`Planner`/`RiskScorer`
API. Layering is enforced later with dependency-cruiser.

## License

MIT