import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/core/ledger.js';
import { buildPlan, serializePlan } from '../src/core/planner.js';
import {
  ApplyError,
  applyPlan,
  assertPlanMatchesRequest,
  installCommandForPlan,
  type CommandResult,
  type CommandRunner,
} from '../src/core/apply.js';
import { runCli } from '../src/cli/main.js';

const NOW = '2026-03-01T00:00:00.000Z';

/** Temp dirs created by CLI tests; removed after each test. */
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'depledger-apply-'));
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
  return ledger;
}

function samplePlanText(): string {
  const plan = buildPlan(sampleLedger(), {
    pkg: 'lodash',
    to: '4.17.21',
    now: NOW,
    verifyCommand: 'npm test',
  });
  return serializePlan(plan);
}

/** A runner that records commands and fails the one matching `failOn`. */
function scriptedRunner(failOn?: string): {
  run: CommandRunner;
  calls: string[];
} {
  const calls: string[] = [];
  const run: CommandRunner = async (command): Promise<CommandResult> => {
    calls.push(command);
    return {
      command,
      exitCode: failOn !== undefined && command === failOn ? 1 : 0,
      stdout: '',
      stderr: failOn !== undefined && command === failOn ? 'boom' : '',
    };
  };
  return { run, calls };
}

describe('assertPlanMatchesRequest', () => {
  it('accepts an intact plan with no expected digest', () => {
    const plan = JSON.parse(samplePlanText());
    expect(() => assertPlanMatchesRequest(plan)).not.toThrow();
  });

  it('accepts an intact plan whose digest matches the expectation', () => {
    const plan = JSON.parse(samplePlanText());
    expect(() =>
      assertPlanMatchesRequest(plan, plan.planDigest),
    ).not.toThrow();
  });

  it('rejects a tampered plan (digest no longer matches content)', () => {
    const plan = JSON.parse(samplePlanText());
    plan.diff.to = '99.0.0'; // hand-edit without re-digesting
    expect(() => assertPlanMatchesRequest(plan)).toThrow(ApplyError);
    expect(() => assertPlanMatchesRequest(plan)).toThrow(/tampered/i);
  });

  it('rejects a plan whose digest differs from the expected digest', () => {
    const plan = JSON.parse(samplePlanText());
    expect(() => assertPlanMatchesRequest(plan, 'deadbeefdeadbeef')).toThrow(
      ApplyError,
    );
    expect(() => assertPlanMatchesRequest(plan, 'deadbeefdeadbeef')).toThrow(
      /digest mismatch/i,
    );
  });
});

describe('applyPlan — success path', () => {
  it('runs install then verify and appends a bump event with the plan digest', async () => {
    const { run, calls } = scriptedRunner();
    const outcome = await applyPlan({
      planText: samplePlanText(),
      manifestText: '{"dependencies":{"lodash":"4.17.20"}}',
      ledgerText: sampleLedger().toJSONL(),
      installCommand: 'npm install lodash@4.17.21 --save-exact',
      verifyCommand: 'npm test',
      now: NOW,
      run,
    });

    expect(outcome.applied).toBe(true);
    expect(outcome.failure).toBeNull();
    expect(calls).toEqual([
      'npm install lodash@4.17.21 --save-exact',
      'npm test',
    ]);
    expect(outcome.events).toHaveLength(1);
    const event = outcome.events[0];
    expect(event?.type).toBe('bump');
    expect(event?.from).toBe('4.17.20');
    expect(event?.to).toBe('4.17.21');
    expect(event?.planDigest).toBe(JSON.parse(samplePlanText()).planDigest);

    // The ledger text now replays with lodash at 4.17.21.
    const replayed = Ledger.fromJSONL(outcome.ledgerText);
    expect(replayed.index().get('lodash')?.currentVersion).toBe('4.17.21');
  });

  it('skips the verify phase when no verify command is configured', async () => {
    const { run, calls } = scriptedRunner();
    const outcome = await applyPlan({
      planText: samplePlanText(),
      manifestText: '{}',
      ledgerText: sampleLedger().toJSONL(),
      installCommand: 'npm install lodash@4.17.21 --save-exact',
      now: NOW,
      run,
    });
    expect(outcome.applied).toBe(true);
    expect(calls).toEqual(['npm install lodash@4.17.21 --save-exact']);
  });

  it('never mutates the manifest bytes', async () => {
    const manifest = '{"dependencies":{"lodash":"4.17.20"}}';
    const outcome = await applyPlan({
      planText: samplePlanText(),
      manifestText: manifest,
      ledgerText: sampleLedger().toJSONL(),
      installCommand: 'npm install lodash@4.17.21 --save-exact',
      verifyCommand: 'npm test',
      now: NOW,
      run: scriptedRunner().run,
    });
    expect(outcome.manifestText).toBe(manifest);
  });
});

describe('applyPlan — failure triggers rollback', () => {
  it('restores manifest and ledger and appends a rollback event when install fails', async () => {
    const ledgerText = sampleLedger().toJSONL();
    const manifest = '{"dependencies":{"lodash":"4.17.20"}}';
    const outcome = await applyPlan({
      planText: samplePlanText(),
      manifestText: manifest,
      ledgerText,
      installCommand: 'npm install lodash@4.17.21 --save-exact',
      verifyCommand: 'npm test',
      now: NOW,
      run: scriptedRunner('npm install lodash@4.17.21 --save-exact').run,
    });

    expect(outcome.applied).toBe(false);
    expect(outcome.failure).toMatch(/install command failed/);
    // Manifest untouched (restored = original bytes).
    expect(outcome.manifestText).toBe(manifest);
    // Ledger: original events + a rollback event, still pinned at 4.17.20.
    expect(outcome.ledgerText).not.toBe(ledgerText);
    const replayed = Ledger.fromJSONL(outcome.ledgerText);
    expect(replayed.index().get('lodash')?.currentVersion).toBe('4.17.20');
    const last = replayed.all().at(-1);
    expect(last?.type).toBe('rollback');
    expect(last?.from).toBe('4.17.21');
    expect(last?.to).toBe('4.17.20');
    expect(last?.detail).toMatch(/auto-rollback/);
  });

  it('rolls back when the verify (test) command fails', async () => {
    const outcome = await applyPlan({
      planText: samplePlanText(),
      manifestText: '{}',
      ledgerText: sampleLedger().toJSONL(),
      installCommand: 'npm install lodash@4.17.21 --save-exact',
      verifyCommand: 'npm test',
      now: NOW,
      run: scriptedRunner('npm test').run,
    });

    expect(outcome.applied).toBe(false);
    expect(outcome.failure).toMatch(/verify command failed/);
    const replayed = Ledger.fromJSONL(outcome.ledgerText);
    expect(replayed.index().get('lodash')?.currentVersion).toBe('4.17.20');
    expect(replayed.all().at(-1)?.type).toBe('rollback');
    // No bump event was ever appended on the failure path.
    expect(
      replayed.all().filter((e) => e.type === 'bump'),
    ).toHaveLength(0);
  });

  it('a failing apply never leaves a bump event in the ledger', async () => {
    const outcome = await applyPlan({
      planText: samplePlanText(),
      manifestText: '{}',
      ledgerText: sampleLedger().toJSONL(),
      installCommand: 'npm install lodash@4.17.21 --save-exact',
      verifyCommand: 'npm test',
      now: NOW,
      run: scriptedRunner('npm test').run,
    });
    expect(
      Ledger.fromJSONL(outcome.ledgerText)
        .all()
        .some((e) => e.type === 'bump'),
    ).toBe(false);
  });
});

describe('applyPlan — digest gate', () => {
  it('refuses to apply when the expected digest does not match', async () => {
    const { run, calls } = scriptedRunner();
    await expect(
      applyPlan({
        planText: samplePlanText(),
        expectedDigest: '0000000000000000',
        manifestText: '{}',
        ledgerText: sampleLedger().toJSONL(),
        installCommand: 'npm install lodash@4.17.21 --save-exact',
        now: NOW,
        run,
      }),
    ).rejects.toThrow(ApplyError);
    // No command ran: the gate fires before any mutation.
    expect(calls).toEqual([]);
  });

  it('refuses to apply a tampered plan file', async () => {
    const plan = JSON.parse(samplePlanText());
    plan.risk.score = 0; // hand-edit
    const tampered = `${JSON.stringify(plan, null, 2)}\n`;
    await expect(
      applyPlan({
        planText: tampered,
        manifestText: '{}',
        ledgerText: sampleLedger().toJSONL(),
        installCommand: 'npm install lodash@4.17.21 --save-exact',
        now: NOW,
        run: scriptedRunner().run,
      }),
    ).rejects.toThrow(/tampered/i);
  });

  it('rejects invalid plan JSON with ApplyError', async () => {
    await expect(
      applyPlan({
        planText: 'not json',
        manifestText: '{}',
        ledgerText: '',
        installCommand: 'true',
        now: NOW,
      }),
    ).rejects.toThrow(ApplyError);
  });
});

describe('installCommandForPlan', () => {
  it('derives an npm install command from the plan', () => {
    const plan = JSON.parse(samplePlanText());
    expect(installCommandForPlan(plan)).toBe(
      'npm install lodash@4.17.21 --save-exact',
    );
  });

  it('derives a pip install command for pypi plans', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'requests',
      version: '2.28.0',
      reason: 'http client used by the importer',
    });
    const plan = buildPlan(ledger, {
      pkg: 'requests',
      to: '2.31.0',
      now: NOW,
      ecosystem: 'pypi',
    });
    expect(installCommandForPlan(plan)).toBe('pip install requests==2.31.0');
  });
});

describe('CLI: bump apply', () => {
  async function setupProject(verifyCmd?: string): Promise<{
    dir: string;
    ledgerPath: string;
    planPath: string;
    manifestPath: string;
  }> {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, '.depledger', 'ledger.jsonl');
    const manifestPath = join(dir, 'package.json');
    const planPath = join(dir, 'plan.json');

    const ledger = sampleLedger();
    await mkdir(join(dir, '.depledger'), { recursive: true });
    await writeFile(ledgerPath, ledger.toJSONL(), 'utf8');
    await writeFile(
      manifestPath,
      JSON.stringify({ dependencies: { lodash: '4.17.20' } }, null, 2),
      'utf8',
    );

    const planArgs = [
      '--ledger',
      ledgerPath,
      'bump',
      'plan',
      'lodash',
      '--to',
      '4.17.21',
      '--out',
      planPath,
      '--now',
      NOW,
    ];
    if (verifyCmd !== undefined) {
      planArgs.push('--verify', verifyCmd);
    }
    const code = await runCli(planArgs);
    expect(code).toBe(0);
    return { dir, ledgerPath, planPath, manifestPath };
  }

  it('dry-run (no --apply) never mutates the ledger', async () => {
    const { ledgerPath, planPath, manifestPath } = await setupProject();
    const before = await readFile(ledgerPath, 'utf8');
    const manifestBefore = await readFile(manifestPath, 'utf8');

    const code = await runCli([
      '--ledger',
      ledgerPath,
      'bump',
      'apply',
      'lodash',
      '--plan',
      planPath,
      '--manifest',
      manifestPath,
      '--install',
      'true',
      '--verify',
      'true',
    ]);
    expect(code).toBe(0);

    const after = await readFile(ledgerPath, 'utf8');
    expect(after).toBe(before);
    expect(await readFile(manifestPath, 'utf8')).toBe(manifestBefore);
    // No bump or rollback event was appended.
    const replayed = Ledger.fromJSONL(after);
    expect(replayed.index().get('lodash')?.currentVersion).toBe('4.17.20');
    expect(replayed.all().some((e) => e.type === 'bump')).toBe(false);
    expect(replayed.all().some((e) => e.type === 'rollback')).toBe(false);
  });

  it('--apply with a failing verify command rolls back and exits 1', async () => {
    const { ledgerPath, planPath, manifestPath } = await setupProject();
    const before = await readFile(ledgerPath, 'utf8');

    const code = await runCli([
      '--ledger',
      ledgerPath,
      'bump',
      'apply',
      'lodash',
      '--plan',
      planPath,
      '--manifest',
      manifestPath,
      '--apply',
      '--install',
      'true',
      '--verify',
      'false', // exits 1
    ]);
    expect(code).toBe(1);

    const after = await readFile(ledgerPath, 'utf8');
    expect(after).not.toBe(before);
    const replayed = Ledger.fromJSONL(after);
    // Still pinned at 4.17.20, with a rollback event explaining the revert.
    expect(replayed.index().get('lodash')?.currentVersion).toBe('4.17.20');
    const last = replayed.all().at(-1);
    expect(last?.type).toBe('rollback');
    expect(last?.detail).toMatch(/auto-rollback/);
    // No bump event survived the rollback.
    expect(replayed.all().some((e) => e.type === 'bump')).toBe(false);
    // Manifest untouched.
    expect(await readFile(manifestPath, 'utf8')).toContain('4.17.20');
  });

  it('--apply with a matching plan digest succeeds and records the bump', async () => {
    const { ledgerPath, planPath, manifestPath } = await setupProject();
    const plan = JSON.parse(await readFile(planPath, 'utf8'));

    const code = await runCli([
      '--ledger',
      ledgerPath,
      'bump',
      'apply',
      'lodash',
      '--plan',
      planPath,
      '--manifest',
      manifestPath,
      '--apply',
      '--plan-digest',
      plan.planDigest,
      '--install',
      'true',
      '--verify',
      'true',
    ]);
    expect(code).toBe(0);

    const replayed = Ledger.fromJSONL(await readFile(ledgerPath, 'utf8'));
    expect(replayed.index().get('lodash')?.currentVersion).toBe('4.17.21');
    const last = replayed.all().at(-1);
    expect(last?.type).toBe('bump');
    expect(last?.planDigest).toBe(plan.planDigest);
  });

  it('refuses --apply when --plan-digest does not match the plan', async () => {
    const { ledgerPath, planPath, manifestPath } = await setupProject();
    const before = await readFile(ledgerPath, 'utf8');

    const code = await runCli([
      '--ledger',
      ledgerPath,
      'bump',
      'apply',
      'lodash',
      '--plan',
      planPath,
      '--manifest',
      manifestPath,
      '--apply',
      '--plan-digest',
      'ffffffffffffffff',
      '--install',
      'true',
    ]);
    expect(code).toBe(1);
    expect(await readFile(ledgerPath, 'utf8')).toBe(before);
  });

  it('emits NDJSON with --json', async () => {
    const { ledgerPath, planPath, manifestPath } = await setupProject();
    const lines: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli([
        '--json',
        '--ledger',
        ledgerPath,
        'bump',
        'apply',
        'lodash',
        '--plan',
        planPath,
        '--manifest',
        manifestPath,
        '--install',
        'true',
        '--verify',
        'true',
      ]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
    const payloads = lines
      .join('')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const apply = payloads.find((p) => p['type'] === 'apply');
    expect(apply).toBeDefined();
    expect(apply?.['applied']).toBe(true);
    expect(apply?.['mutated']).toBe(false); // dry-run
  });
});