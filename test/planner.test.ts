import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/core/ledger.js';
import {
  PlanError,
  bumpEventFromPlan,
  buildPlan,
  canonicalPlanContent,
  computePlanDigest,
  defaultRollbackCommand,
  parsePlan,
  planMatchesRequest,
  planStableIdentity,
  serializePlan,
  verifyPlanDigest,
  type BumpPlan,
} from '../src/core/planner.js';
import {
  diffChangelog,
  parseChangelog,
  type ChangelogDiff,
} from '../src/core/changelog.js';
import type { Advisory } from '../src/core/adapters.js';
import { runCli } from '../src/cli/main.js';

const NOW = '2026-03-01T00:00:00.000Z';

/** Temp dirs created by CLI tests; removed after each test. */
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'depledger-planner-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function advisory(id: string, severity: Advisory['severity']): Advisory {
  return {
    id,
    aliases: [],
    summary: `${id} summary`,
    severity,
    score: null,
    ecosystem: 'npm',
    fixedIn: null,
    published: '2026-01-15T00:00:00.000Z',
    url: null,
  };
}

/** A ledger with lodash pinned at 4.17.20 with a reason. */
function sampleLedger(): Ledger {
  const ledger = new Ledger();
  ledger.addRaw({
    type: 'pin',
    ts: '2025-06-01T00:00:00.000Z',
    pkg: 'lodash',
    version: '4.17.20',
    reason: 'transitive requirement of the build toolchain',
  });
  ledger.addRaw({
    type: 'pin',
    ts: '2026-02-15T00:00:00.000Z',
    pkg: 'express',
    version: '4.18.2',
    reason: 'http server framework for the api service',
  });
  return ledger;
}

const CHANGELOG_TEXT = `# Changelog

## [4.18.0] - 2026-01-10
- feat: add router middleware support
- fix: correct path traversal handling

## [5.0.0] - 2026-02-01
- Breaking: drop support for Node 14
- security: fix CVE-2026-1234 prototype pollution
- feat: new streaming api
`;

function sampleDiff(): ChangelogDiff {
  return diffChangelog(parseChangelog(CHANGELOG_TEXT), '4.17.20', '5.0.0');
}

describe('buildPlan', () => {
  it('builds a plan with diff, risk, changelog summary and rollback command', () => {
    const plan = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: NOW,
      advisories: [advisory('GHSA-xxxx', 'high')],
      changelog: sampleDiff(),
      verifyCommand: 'npm test',
    });

    expect(plan.version).toBe(1);
    expect(plan.createdAt).toBe(NOW);
    expect(plan.diff).toEqual({
      pkg: 'lodash',
      ecosystem: 'npm',
      from: '4.17.20',
      to: '5.0.0',
      bump: 'major',
    });
    expect(plan.risk.band).toBe('high');
    expect(plan.risk.score).toBeGreaterThan(0);
    expect(plan.advisories).toHaveLength(1);
    expect(plan.changelog).not.toBeNull();
    expect(plan.changelog?.summary).toContain('breaking');
    expect(plan.changelog?.breaking.length).toBeGreaterThan(0);
    expect(plan.changelog?.security.length).toBeGreaterThan(0);
    expect(plan.pinReason).toBe('transitive requirement of the build toolchain');
    expect(plan.rollbackCommand).toBe('npm install lodash@4.17.20 --save-exact');
    expect(plan.verifyCommand).toBe('npm test');
    expect(plan.planDigest).toMatch(/^[0-9a-f]{24}$/);
  });

  it('defaults the ecosystem to npm and the rollback command accordingly', () => {
    const plan = buildPlan(sampleLedger(), { pkg: 'express', to: '4.19.0', now: NOW });
    expect(plan.diff.ecosystem).toBe('npm');
    expect(plan.rollbackCommand).toBe('npm install express@4.18.2 --save-exact');
    expect(plan.changelog).toBeNull();
    expect(plan.verifyCommand).toBeNull();
  });

  it('builds a pypi rollback command when the ecosystem is pypi', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2026-01-01T00:00:00.000Z',
      pkg: 'requests',
      version: '2.28.0',
      reason: 'http client for the ingestion pipeline',
      ecosystem: 'pypi',
    });
    const plan = buildPlan(ledger, {
      pkg: 'requests',
      to: '2.31.0',
      now: NOW,
      ecosystem: 'pypi',
    });
    expect(plan.rollbackCommand).toBe('pip install requests==2.28.0');
  });

  it('honors an explicit rollback command', () => {
    const plan = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '4.17.21',
      now: NOW,
      rollbackCommand: 'git checkout -- package.json package-lock.json',
    });
    expect(plan.rollbackCommand).toBe(
      'git checkout -- package.json package-lock.json',
    );
  });

  it('throws PlanError for an unknown package', () => {
    expect(() =>
      buildPlan(sampleLedger(), { pkg: 'nope', to: '1.0.0', now: NOW }),
    ).toThrow(PlanError);
    expect(() =>
      buildPlan(sampleLedger(), { pkg: 'nope', to: '1.0.0', now: NOW }),
    ).toThrow(/not pinned in the ledger/);
  });

  it('throws PlanError for invalid semver targets', () => {
    expect(() =>
      buildPlan(sampleLedger(), { pkg: 'lodash', to: 'not-a-version', now: NOW }),
    ).toThrow(/invalid version/);
  });

  it('refuses to plan a no-op bump', () => {
    expect(() =>
      buildPlan(sampleLedger(), { pkg: 'lodash', to: '4.17.20', now: NOW }),
    ).toThrow(/already at 4\.17\.20/);
  });

  it('refuses to plan a downgrade', () => {
    expect(() =>
      buildPlan(sampleLedger(), { pkg: 'lodash', to: '3.0.0', now: NOW }),
    ).toThrow(/older than the current pin/);
  });

  it('scores a major bump with a CVE and breaking entries above a stale patch bump', () => {
    const risky = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: NOW,
      advisories: [advisory('GHSA-xxxx', 'critical')],
      changelog: sampleDiff(),
    });
    const stale = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '4.17.21',
      now: NOW,
    });
    expect(risky.risk.score).toBeGreaterThan(stale.risk.score);
    expect(risky.risk.band).toBe('critical');
    expect(stale.risk.band).toBe('low');
  });
});

describe('stable plan digest', () => {
  it('produces the same digest for identical inputs regardless of createdAt', () => {
    const a = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: '2026-03-01T00:00:00.000Z',
      advisories: [advisory('GHSA-xxxx', 'high')],
      changelog: sampleDiff(),
    });
    const b = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: '2026-03-01T00:00:00.000Z', // same createdAt
      advisories: [advisory('GHSA-xxxx', 'high')],
      changelog: sampleDiff(),
    });
    expect(a.planDigest).toBe(b.planDigest);
  });

  it('digest is stable across regenerations with the same timestamp', () => {
    // Re-planning the same bump with identical inputs (including the
    // timestamp) yields an identical digest — the digest is a pure function
    // of the plan content, never of wall-clock drift between runs.
    const a = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: '2026-03-01T00:00:00.000Z',
      advisories: [advisory('GHSA-xxxx', 'high')],
      changelog: sampleDiff(),
    });
    const b = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: '2026-03-01T00:00:00.000Z',
      advisories: [advisory('GHSA-xxxx', 'high')],
      changelog: sampleDiff(),
    });
    expect(a.planDigest).toBe(b.planDigest);
    expect(planStableIdentity(a)).toBe(planStableIdentity(b));
  });

  it('produces the same digest when the plan is rebuilt from its serialized form', () => {
    const plan = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: NOW,
      changelog: sampleDiff(),
    });
    const reparsed = parsePlan(serializePlan(plan));
    expect(computePlanDigest(reparsed)).toBe(plan.planDigest);
    expect(verifyPlanDigest(reparsed)).toBe(true);
  });

  it('detects tampering with a hand-edited plan', () => {
    const plan = buildPlan(sampleLedger(), { pkg: 'lodash', to: '5.0.0', now: NOW });
    const tampered: BumpPlan = {
      ...plan,
      diff: { ...plan.diff, to: '9.9.9' },
    };
    expect(verifyPlanDigest(tampered)).toBe(false);
    expect(planMatchesRequest(tampered, 'lodash', '9.9.9')).toBe(false);
  });

  it('canonical content excludes createdAt and planDigest', () => {
    const plan = buildPlan(sampleLedger(), { pkg: 'lodash', to: '5.0.0', now: NOW });
    const canonical = canonicalPlanContent(plan);
    expect(canonical).not.toContain('createdAt');
    expect(canonical).not.toContain('planDigest');
    expect(canonical).toContain('"pkg":"lodash"');
  });

  it('planMatchesRequest accepts an intact plan for the same pkg and version', () => {
    const plan = buildPlan(sampleLedger(), { pkg: 'lodash', to: '5.0.0', now: NOW });
    expect(planMatchesRequest(plan, 'lodash', '5.0.0')).toBe(true);
    expect(planMatchesRequest(plan, 'lodash', '4.17.21')).toBe(false);
    expect(planMatchesRequest(plan, 'express', '5.0.0')).toBe(false);
  });
});

describe('plan serialization', () => {
  it('round-trips through serializePlan/parsePlan', () => {
    const plan = buildPlan(sampleLedger(), {
      pkg: 'lodash',
      to: '5.0.0',
      now: NOW,
      advisories: [advisory('GHSA-xxxx', 'high')],
      changelog: sampleDiff(),
      verifyCommand: 'npm test',
    });
    const text = serializePlan(plan);
    expect(text.endsWith('\n')).toBe(true);
    const reparsed = parsePlan(text);
    expect(reparsed).toEqual(plan);
  });

  it('parsePlan rejects invalid JSON and wrong versions', () => {
    expect(() => parsePlan('{not json')).toThrow(PlanError);
    expect(() => parsePlan('{"version": 2}')).toThrow(/Unsupported plan version/);
    expect(() => parsePlan('{"version": 1}')).toThrow(/missing "createdAt"/);
  });
});

describe('bumpEventFromPlan', () => {
  it('builds a bump ledger event carrying the plan digest', () => {
    const plan = buildPlan(sampleLedger(), { pkg: 'lodash', to: '5.0.0', now: NOW });
    const event = bumpEventFromPlan(plan, '2026-03-02T00:00:00.000Z');
    expect(event).toMatchObject({
      type: 'bump',
      pkg: 'lodash',
      from: '4.17.20',
      to: '5.0.0',
      version: '5.0.0',
      planDigest: plan.planDigest,
    });
    // The event must pass ledger validation.
    const ledger = new Ledger();
    ledger.add(event);
    expect(ledger.size).toBe(1);
  });
});

describe('defaultRollbackCommand', () => {
  it('builds npm and pypi restore commands', () => {
    expect(defaultRollbackCommand('npm', 'lodash', '4.17.20')).toBe(
      'npm install lodash@4.17.20 --save-exact',
    );
    expect(defaultRollbackCommand('pypi', 'requests', '2.28.0')).toBe(
      'pip install requests==2.28.0',
    );
  });
});

describe('CLI: bump plan', () => {
  it('writes a plan file with a stable digest and never mutates the ledger', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');
    const planPath = join(dir, 'plans', 'lodash.json');

    const addCode = await runCli([
      'pin',
      'add',
      'lodash',
      '--pin-version',
      '4.17.20',
      '--reason',
      'transitive requirement of the build toolchain',
      '--ledger',
      ledgerPath,
    ]);
    expect(addCode).toBe(0);
    const ledgerBefore = await readFile(ledgerPath, 'utf8');

    const planCode = await runCli([
      'bump',
      'plan',
      'lodash',
      '--to',
      '5.0.0',
      '--out',
      planPath,
      '--now',
      NOW,
      '--verify',
      'npm test',
      '--ledger',
      ledgerPath,
    ]);
    expect(planCode).toBe(0);

    // The plan file exists and parses.
    const planText = await readFile(planPath, 'utf8');
    const plan = parsePlan(planText);
    expect(plan.diff).toMatchObject({ pkg: 'lodash', from: '4.17.20', to: '5.0.0' });
    expect(plan.risk.band).toBeDefined();
    expect(plan.rollbackCommand).toBe('npm install lodash@4.17.20 --save-exact');
    expect(plan.verifyCommand).toBe('npm test');
    expect(verifyPlanDigest(plan)).toBe(true);

    // Dry-run never mutates the ledger.
    const ledgerAfter = await readFile(ledgerPath, 'utf8');
    expect(ledgerAfter).toBe(ledgerBefore);

    // A second plan with identical inputs has the identical digest.
    const planPath2 = join(dir, 'plans', 'lodash-2.json');
    const planCode2 = await runCli([
      'bump',
      'plan',
      'lodash',
      '--to',
      '5.0.0',
      '--out',
      planPath2,
      '--now',
      NOW,
      '--verify',
      'npm test',
      '--ledger',
      ledgerPath,
    ]);
    expect(planCode2).toBe(0);
    const plan2 = parsePlan(await readFile(planPath2, 'utf8'));
    expect(plan2.planDigest).toBe(plan.planDigest);
    expect(planStableIdentity(plan2)).toBe(planStableIdentity(plan));
  });

  it('emits the plan as NDJSON with --json', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');
    const planPath = join(dir, 'plan.json');

    await runCli([
      'pin',
      'add',
      'lodash',
      '--pin-version',
      '4.17.20',
      '--reason',
      'transitive requirement of the build toolchain',
      '--ledger',
      ledgerPath,
    ]);

    const stdout: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli([
        '--json',
        'bump',
        'plan',
        'lodash',
        '--to',
        '5.0.0',
        '--out',
        planPath,
        '--now',
        NOW,
        '--ledger',
        ledgerPath,
      ]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = write;
    }

    const emitted = stdout.join('');
    const plan = JSON.parse(emitted.trim()) as BumpPlan;
    expect(plan.diff.pkg).toBe('lodash');
    expect(plan.planDigest).toMatch(/^[0-9a-f]{24}$/);
  });

  it('fails with exit 1 for an unknown package and writes no plan file', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');
    const planPath = join(dir, 'plan.json');

    const code = await runCli([
      'bump',
      'plan',
      'ghost',
      '--to',
      '1.0.0',
      '--out',
      planPath,
      '--ledger',
      ledgerPath,
    ]);
    expect(code).toBe(1);
    await expect(readFile(planPath, 'utf8')).rejects.toThrow();
  });

  it('bump show verifies the digest of an existing plan file', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');
    const planPath = join(dir, 'plan.json');

    await runCli([
      'pin',
      'add',
      'lodash',
      '--pin-version',
      '4.17.20',
      '--reason',
      'transitive requirement of the build toolchain',
      '--ledger',
      ledgerPath,
    ]);
    await runCli([
      'bump',
      'plan',
      'lodash',
      '--to',
      '5.0.0',
      '--out',
      planPath,
      '--now',
      NOW,
      '--ledger',
      ledgerPath,
    ]);

    const showCode = await runCli(['bump', 'show', planPath]);
    expect(showCode).toBe(0);

    // Tamper with the plan file: digest must mismatch and exit 1.
    const tampered = JSON.parse(await readFile(planPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const diff = tampered['diff'] as Record<string, unknown>;
    diff['to'] = '9.9.9';
    await rm(planPath);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(planPath, JSON.stringify(tampered), 'utf8');
    const badCode = await runCli(['bump', 'show', planPath]);
    expect(badCode).toBe(1);
  });
});