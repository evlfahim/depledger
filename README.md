# DepLedger

A local-first dependency ledger that records *why* every pin exists, what changed
since, how risky a bump is, and then applies the bump with verification and
automatic rollback — so decisions carry their reasoning instead of arriving as a
bare PR diff.

Better than Renovate/Dependabot PRs by keeping the reason and risk attached
instead of a bare diff.

## Status

Step 1 (scaffold) is complete: TypeScript ESM project with vitest, eslint, and
the `src/core` / `src/cli` / `src/web` layout. Ledger store, scanners, risk
scoring, bump planner, audit gate and viewer land in subsequent steps.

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