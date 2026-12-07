import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUDIT_EXIT,
  DEFAULT_AUDIT_POLICY,
  advisoryAgeDays,
  checkRiskAboveThreshold,
  checkStaleCriticalCves,
  checkUnexplainedPins,
  formatAudit,
  parseAuditPolicy,
  runAudit,
  runAuditJSONL,
  validateAuditPolicy,
  type AuditFacts,
  type AuditPolicy,
} from '../src/core/audit.js';
import { Ledger } from '../src/core/ledger.js';
import type { Advisory } from '../src/core/adapters.js';
import { runCli } from '../src/cli/main.js';

const NOW = '2026-03-01T00:00:00.000Z';

/** Temp dirs created by CLI tests; removed after each test. */
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'depledger-audit-'));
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function advisory(partial: Partial<Advisory> & Pick<Advisory, 'id'>): Advisory {
  return {
    aliases: [],
    summary: 'test advisory',
    severity: 'critical',
    score: 9.8,
    ecosystem: 'npm',
    fixedIn: null,
    published: '2025-01-01T00:00:00Z',
    url: null,
    ...partial,
  };
}

/** A ledger with one explained pin and one unexplained pin. */
function mixedLedger(): Ledger {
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
    ts: '2025-06-02T00:00:00.000Z',
    pkg: 'left-pad',
    version: '1.3.0',
  });
  return ledger;
}

/** Facts keyed by package: advisories and latest versions. */
function factsFor(
  advisories: Record<string, readonly Advisory[]>,
  latest: Record<string, string> = {},
  covered: Record<string, boolean> = {},
): AuditFacts {
  return {
    now: NOW,
    advisoriesFor: (pkg, version) => advisories[`${pkg}@${version}`] ?? [],
    latestFor: (pkg) => latest[pkg] ?? null,
    coveredByTests: (pkg) => covered[pkg] ?? false,
  };
}

// ---------------------------------------------------------------------------
// Exit codes
// ---------------------------------------------------------------------------

describe('audit exit codes', () => {
  it('defines distinct codes for each failure mode', () => {
    expect(AUDIT_EXIT.clean).toBe(0);
    expect(AUDIT_EXIT.usage).toBe(1);
    expect(AUDIT_EXIT.unexplainedPin).toBe(2);
    expect(AUDIT_EXIT.staleCriticalCve).toBe(3);
    expect(AUDIT_EXIT.riskAboveThreshold).toBe(4);
    const codes = [
      AUDIT_EXIT.clean,
      AUDIT_EXIT.usage,
      AUDIT_EXIT.unexplainedPin,
      AUDIT_EXIT.staleCriticalCve,
      AUDIT_EXIT.riskAboveThreshold,
    ];
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('returns 0 for a clean ledger', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2026-01-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.21',
      reason: 'transitive requirement of the build toolchain',
    });
    const result = runAudit(ledger, {}, factsFor({}));
    expect(result.clean).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.violations).toEqual([]);
  });

  it('returns 2 when a pin has no reason', () => {
    const result = runAudit(mixedLedger(), {}, factsFor({}));
    expect(result.exitCode).toBe(AUDIT_EXIT.unexplainedPin);
    expect(result.violations.some((v) => v.kind === 'unexplained-pin' && v.pkg === 'left-pad')).toBe(true);
  });

  it('returns 3 for a critical CVE older than the policy window', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    const facts = factsFor({
      'lodash@4.17.20': [
        advisory({ id: 'GHSA-old', published: '2025-01-01T00:00:00Z' }),
      ],
    });
    const result = runAudit(ledger, {}, facts);
    expect(result.exitCode).toBe(AUDIT_EXIT.staleCriticalCve);
    const violation = result.violations.find((v) => v.kind === 'stale-critical-cve');
    expect(violation?.pkg).toBe('lodash');
    expect(violation?.advisory?.id).toBe('GHSA-old');
  });

  it('returns 4 when a pin scores above the risk threshold', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2024-01-01T00:00:00.000Z',
      pkg: 'left-pad',
      version: '1.0.0',
      reason: 'pinned for the legacy build pipeline',
    });
    // Major bump distance + critical CVE + very old pin -> high score.
    const facts = factsFor(
      {
        'left-pad@1.0.0': [
          advisory({ id: 'GHSA-crit', published: '2026-02-20T00:00:00Z' }),
        ],
      },
      { 'left-pad': '2.0.0' },
    );
    const result = runAudit(ledger, { maxRiskScore: 50 }, facts);
    expect(result.exitCode).toBe(AUDIT_EXIT.riskAboveThreshold);
    const violation = result.violations.find((v) => v.kind === 'risk-above-threshold');
    expect(violation?.pkg).toBe('left-pad');
    expect(violation?.risk?.score).toBeGreaterThan(50);
  });

  it('picks the highest-severity exit code when several rules fail', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2024-01-01T00:00:00.000Z',
      pkg: 'left-pad',
      version: '1.0.0',
      reason: 'pinned for the legacy build pipeline',
    });
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-02T00:00:00.000Z',
      pkg: 'mystery',
      version: '0.1.0',
    });
    const facts = factsFor(
      {
        'left-pad@1.0.0': [
          advisory({ id: 'GHSA-old', published: '2025-01-01T00:00:00Z' }),
        ],
      },
      { 'left-pad': '2.0.0' },
    );
    const result = runAudit(ledger, { maxRiskScore: 50 }, facts);
    // All three rules fail; the highest code (4) wins.
    expect(result.exitCode).toBe(AUDIT_EXIT.riskAboveThreshold);
    const kinds = new Set(result.violations.map((v) => v.kind));
    expect(kinds).toContain('unexplained-pin');
    expect(kinds).toContain('stale-critical-cve');
    expect(kinds).toContain('risk-above-threshold');
  });
});

// ---------------------------------------------------------------------------
// Individual rules
// ---------------------------------------------------------------------------

describe('checkUnexplainedPins', () => {
  it('flags pins without a reason', () => {
    const violations = checkUnexplainedPins(mixedLedger(), DEFAULT_AUDIT_POLICY);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.kind).toBe('unexplained-pin');
    expect(violations[0]?.pkg).toBe('left-pad');
    expect(violations[0]?.exitCode).toBe(AUDIT_EXIT.unexplainedPin);
  });

  it('does not flag weak reasons unless flagWeakReasons is set', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'tiny',
      version: '1.0.0',
      reason: 'why',
    });
    expect(checkUnexplainedPins(ledger, DEFAULT_AUDIT_POLICY)).toHaveLength(0);
    const strict = checkUnexplainedPins(ledger, {
      ...DEFAULT_AUDIT_POLICY,
      flagWeakReasons: true,
    });
    expect(strict).toHaveLength(1);
    expect(strict[0]?.kind).toBe('unexplained-pin');
  });

  it('honors a custom minReasonLength', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'tiny',
      version: '1.0.0',
      reason: 'needed by express',
    });
    const strict = checkUnexplainedPins(ledger, {
      ...DEFAULT_AUDIT_POLICY,
      minReasonLength: 30,
      flagWeakReasons: true,
    });
    expect(strict).toHaveLength(1);
  });
});

describe('checkStaleCriticalCves', () => {
  it('flags critical advisories older than the window', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    const facts = factsFor({
      'lodash@4.17.20': [
        advisory({ id: 'GHSA-old', published: '2025-01-01T00:00:00Z' }),
      ],
    });
    const violations = checkStaleCriticalCves(ledger, DEFAULT_AUDIT_POLICY, facts);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.exitCode).toBe(AUDIT_EXIT.staleCriticalCve);
  });

  it('ignores recent critical advisories', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2026-02-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    const facts = factsFor({
      'lodash@4.17.20': [
        advisory({ id: 'GHSA-new', published: '2026-02-20T00:00:00Z' }),
      ],
    });
    expect(checkStaleCriticalCves(ledger, DEFAULT_AUDIT_POLICY, facts)).toHaveLength(0);
  });

  it('ignores non-critical advisories regardless of age', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    const facts = factsFor({
      'lodash@4.17.20': [
        advisory({ id: 'GHSA-high', severity: 'high', published: '2024-01-01T00:00:00Z' }),
      ],
    });
    expect(checkStaleCriticalCves(ledger, DEFAULT_AUDIT_POLICY, facts)).toHaveLength(0);
  });

  it('never flags advisories without a publication date', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    const facts = factsFor({
      'lodash@4.17.20': [advisory({ id: 'GHSA-unknown', published: null })],
    });
    expect(checkStaleCriticalCves(ledger, DEFAULT_AUDIT_POLICY, facts)).toHaveLength(0);
  });

  it('treats age exactly at the limit as fresh (strictly older than N days)', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    // Published exactly 30 days before NOW -> age 30, limit 30 -> not stale.
    const facts = factsFor({
      'lodash@4.17.20': [
        advisory({ id: 'GHSA-edge', published: '2026-01-30T00:00:00Z' }),
      ],
    });
    expect(checkStaleCriticalCves(ledger, DEFAULT_AUDIT_POLICY, facts)).toHaveLength(0);
    // One day older -> stale.
    const older = factsFor({
      'lodash@4.17.20': [
        advisory({ id: 'GHSA-edge', published: '2026-01-29T00:00:00Z' }),
      ],
    });
    expect(checkStaleCriticalCves(ledger, DEFAULT_AUDIT_POLICY, older)).toHaveLength(1);
  });
});

describe('checkRiskAboveThreshold', () => {
  it('flags a stale major-bump pin with a critical CVE', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2024-01-01T00:00:00.000Z',
      pkg: 'left-pad',
      version: '1.0.0',
      reason: 'pinned for the legacy build pipeline',
    });
    const facts = factsFor(
      {
        'left-pad@1.0.0': [
          advisory({ id: 'GHSA-crit', published: '2026-02-20T00:00:00Z' }),
        ],
      },
      { 'left-pad': '2.0.0' },
    );
    const violations = checkRiskAboveThreshold(ledger, { ...DEFAULT_AUDIT_POLICY, maxRiskScore: 50 }, facts);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.exitCode).toBe(AUDIT_EXIT.riskAboveThreshold);
    expect(violations[0]?.risk?.score).toBeGreaterThan(50);
  });

  it('does not flag a fresh patch pin with no advisories', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2026-02-25T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    const facts = factsFor({}, { lodash: '4.17.21' });
    expect(checkRiskAboveThreshold(ledger, DEFAULT_AUDIT_POLICY, facts)).toHaveLength(0);
  });

  it('test coverage relieves the score below the threshold', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2024-01-01T00:00:00.000Z',
      pkg: 'left-pad',
      version: '1.0.0',
      reason: 'pinned for the legacy build pipeline',
    });
    const uncovered = factsFor(
      {
        'left-pad@1.0.0': [
          advisory({ id: 'GHSA-crit', published: '2026-02-20T00:00:00Z' }),
        ],
      },
      { 'left-pad': '2.0.0' },
    );
    const covered = factsFor(
      {
        'left-pad@1.0.0': [
          advisory({ id: 'GHSA-crit', published: '2026-02-20T00:00:00Z' }),
        ],
      },
      { 'left-pad': '2.0.0' },
      { 'left-pad': true },
    );
    const uncoveredViolations = checkRiskAboveThreshold(ledger, { ...DEFAULT_AUDIT_POLICY, maxRiskScore: 60 }, uncovered);
    const coveredViolations = checkRiskAboveThreshold(ledger, { ...DEFAULT_AUDIT_POLICY, maxRiskScore: 60 }, covered);
    expect(uncoveredViolations).toHaveLength(1);
    expect(coveredViolations).toHaveLength(0);
  });
});

describe('advisoryAgeDays', () => {
  it('computes whole days between publication and now', () => {
    expect(
      advisoryAgeDays(advisory({ id: 'X', published: '2026-02-27T00:00:00Z' }), NOW),
    ).toBe(2);
  });

  it('clamps future or missing dates to 0', () => {
    expect(advisoryAgeDays(advisory({ id: 'X', published: '2026-03-02T00:00:00Z' }), NOW)).toBe(0);
    expect(advisoryAgeDays(advisory({ id: 'X', published: null }), NOW)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Policy parsing/validation
// ---------------------------------------------------------------------------

describe('parseAuditPolicy / validateAuditPolicy', () => {
  it('fills defaults for missing keys', () => {
    const policy = parseAuditPolicy({});
    expect(policy).toEqual(DEFAULT_AUDIT_POLICY);
  });

  it('accepts explicit overrides', () => {
    const policy = parseAuditPolicy({
      criticalCveMaxAgeDays: 7,
      maxRiskScore: 40,
      minReasonLength: 12,
      flagWeakReasons: true,
      reasonsOnly: true,
    });
    expect(policy.criticalCveMaxAgeDays).toBe(7);
    expect(policy.maxRiskScore).toBe(40);
    expect(policy.minReasonLength).toBe(12);
    expect(policy.flagWeakReasons).toBe(true);
    expect(policy.reasonsOnly).toBe(true);
  });

  it('rejects unknown keys', () => {
    expect(() => parseAuditPolicy({ maxRisk: 40 })).toThrow(/unknown key/);
  });

  it('rejects nonsense values', () => {
    expect(() => validateAuditPolicy({ ...DEFAULT_AUDIT_POLICY, criticalCveMaxAgeDays: -1 })).toThrow();
    expect(() => validateAuditPolicy({ ...DEFAULT_AUDIT_POLICY, maxRiskScore: 101 })).toThrow();
    expect(() => validateAuditPolicy({ ...DEFAULT_AUDIT_POLICY, minReasonLength: 0 })).toThrow();
  });

  it('reasonsOnly skips the advisory and risk rules', () => {
    const ledger = mixedLedger();
    const facts = factsFor(
      {
        'left-pad@1.3.0': [
          advisory({ id: 'GHSA-old', published: '2025-01-01T00:00:00Z' }),
        ],
      },
      { 'left-pad': '2.0.0' },
    );
    const result = runAudit(ledger, { reasonsOnly: true }, facts);
    expect(result.violations.every((v) => v.kind === 'unexplained-pin')).toBe(true);
    expect(result.exitCode).toBe(AUDIT_EXIT.unexplainedPin);
  });
});

// ---------------------------------------------------------------------------
// runAudit / runAuditJSONL / formatAudit
// ---------------------------------------------------------------------------

describe('runAudit', () => {
  it('echoes per-package risks and severities', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.20',
      reason: 'transitive requirement of the build toolchain',
    });
    const facts = factsFor(
      {
        'lodash@4.17.20': [
          advisory({ id: 'GHSA-crit', published: '2026-02-20T00:00:00Z' }),
        ],
      },
      { lodash: '4.17.21' },
    );
    const result = runAudit(ledger, {}, facts);
    expect(result.risks.get('lodash')?.score).toBeGreaterThan(0);
    expect(result.severities.get('lodash')).toBe('critical');
  });

  it('audits JSONL text in one call', () => {
    const text =
      '{"type":"pin","ts":"2025-06-02T00:00:00.000Z","pkg":"left-pad","version":"1.3.0"}\n';
    const result = runAuditJSONL(text, {}, { now: NOW });
    expect(result.exitCode).toBe(AUDIT_EXIT.unexplainedPin);
  });

  it('throws on an invalid policy (CLI maps this to exit 1)', () => {
    expect(() =>
      runAudit(new Ledger(), { maxRiskScore: 200 }, { now: NOW }),
    ).toThrow(/maxRiskScore/);
  });
});

describe('formatAudit', () => {
  it('renders one line per violation plus a verdict', () => {
    const result = runAudit(mixedLedger(), {}, { now: NOW });
    const lines = formatAudit(result);
    expect(lines[lines.length - 1]).toMatch(/audit failed/);
    expect(lines.some((l) => l.startsWith('unexplained-pin:'))).toBe(true);
  });

  it('renders a passing verdict for a clean ledger', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2026-01-01T00:00:00.000Z',
      pkg: 'lodash',
      version: '4.17.21',
      reason: 'transitive requirement of the build toolchain',
    });
    const lines = formatAudit(runAudit(ledger, {}, { now: NOW }));
    expect(lines[lines.length - 1]).toMatch(/audit passed/);
  });
});

// ---------------------------------------------------------------------------
// CLI: depledger audit --ci
// ---------------------------------------------------------------------------

describe('CLI audit', () => {
  async function writeLedger(dir: string, events: readonly unknown[]): Promise<string> {
    const path = join(dir, 'ledger.jsonl');
    await writeFile(path, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return path;
  }

  it('exits 0 on a clean ledger', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2026-01-01T00:00:00.000Z',
        pkg: 'lodash',
        version: '4.17.21',
        reason: 'transitive requirement of the build toolchain',
      },
    ]);
    const code = await runCli([
      '--ledger', ledgerPath, 'audit', '--ci', '--now', NOW,
    ]);
    expect(code).toBe(0);
  });

  it('exits 2 for an unexplained pin in --ci mode', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2025-06-02T00:00:00.000Z',
        pkg: 'left-pad',
        version: '1.3.0',
      },
    ]);
    const code = await runCli([
      '--ledger', ledgerPath, 'audit', '--ci', '--now', NOW,
    ]);
    expect(code).toBe(2);
  });

  it('exits 1 (not 2) without --ci for the same ledger', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2025-06-02T00:00:00.000Z',
        pkg: 'left-pad',
        version: '1.3.0',
      },
    ]);
    const code = await runCli(['--ledger', ledgerPath, 'audit', '--now', NOW]);
    expect(code).toBe(1);
  });

  it('exits 3 for a stale critical CVE via --offline fixtures', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2025-06-01T00:00:00.000Z',
        pkg: 'lodash',
        version: '4.17.20',
        reason: 'transitive requirement of the build toolchain',
      },
    ]);
    const fixturePath = join(dir, 'fixtures.json');
    await writeFile(
      fixturePath,
      JSON.stringify({
        advisories: {
          'npm:lodash@4.17.20': [
            {
              id: 'GHSA-old',
              aliases: [],
              summary: 'old critical',
              severity: 'critical',
              score: 9.8,
              ecosystem: 'npm',
              fixedIn: '4.17.21',
              published: '2025-01-01T00:00:00Z',
              url: null,
            },
          ],
        },
      }),
      'utf8',
    );
    const code = await runCli([
      '--ledger', ledgerPath, 'audit', '--ci',
      '--offline', fixturePath,
      '--now', NOW,
    ]);
    expect(code).toBe(3);
  });

  it('exits 4 for risk above threshold via --max-risk', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2024-01-01T00:00:00.000Z',
        pkg: 'left-pad',
        version: '1.0.0',
        reason: 'pinned for the legacy build pipeline',
      },
    ]);
    const fixturePath = join(dir, 'fixtures.json');
    await writeFile(
      fixturePath,
      JSON.stringify({
        packages: {
          'npm:left-pad': {
            ecosystem: 'npm',
            name: 'left-pad',
            latest: '2.0.0',
            versions: [],
          },
        },
        advisories: {
          'npm:left-pad@1.0.0': [
            {
              id: 'GHSA-crit',
              aliases: [],
              summary: 'critical',
              severity: 'critical',
              score: 9.8,
              ecosystem: 'npm',
              fixedIn: '2.0.0',
              published: '2026-02-20T00:00:00Z',
              url: null,
            },
          ],
        },
      }),
      'utf8',
    );
    const code = await runCli([
      '--ledger', ledgerPath, 'audit', '--ci',
      '--offline', fixturePath,
      '--max-risk', '50',
      '--now', NOW,
    ]);
    expect(code).toBe(4);
  });

  it('exits 1 for a bad policy file even in --ci mode', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2026-01-01T00:00:00.000Z',
        pkg: 'lodash',
        version: '4.17.21',
        reason: 'transitive requirement of the build toolchain',
      },
    ]);
    const policyPath = join(dir, 'policy.json');
    await writeFile(policyPath, JSON.stringify({ maxRisk: 40 }), 'utf8');
    const code = await runCli([
      '--ledger', ledgerPath, 'audit', '--ci', '--policy', policyPath,
    ]);
    expect(code).toBe(1);
  });

  it('emits NDJSON with --json', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2025-06-02T00:00:00.000Z',
        pkg: 'left-pad',
        version: '1.3.0',
      },
    ]);
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli([
        '--json', '--ledger', ledgerPath, 'audit', '--ci', '--now', NOW,
      ]);
      expect(code).toBe(2);
    } finally {
      process.stdout.write = origWrite;
    }
    const doc = JSON.parse(chunks.join(''));
    expect(doc.type).toBe('audit');
    expect(doc.clean).toBe(false);
    expect(doc.exitCode).toBe(2);
    expect(doc.violations[0].kind).toBe('unexplained-pin');
    expect(doc.policy).toMatchObject(DEFAULT_AUDIT_POLICY satisfies Partial<AuditPolicy>);
  });

  it('honors a policy file with a custom window', async () => {
    const dir = await makeTempDir();
    const ledgerPath = await writeLedger(dir, [
      {
        type: 'pin',
        ts: '2025-06-01T00:00:00.000Z',
        pkg: 'lodash',
        version: '4.17.20',
        reason: 'transitive requirement of the build toolchain',
      },
    ]);
    const fixturePath = join(dir, 'fixtures.json');
    await writeFile(
      fixturePath,
      JSON.stringify({
        advisories: {
          'npm:lodash@4.17.20': [
            {
              id: 'GHSA-old',
              aliases: [],
              summary: 'old critical',
              severity: 'critical',
              score: 9.8,
              ecosystem: 'npm',
              fixedIn: '4.17.21',
              published: '2025-01-01T00:00:00Z',
              url: null,
            },
          ],
        },
      }),
      'utf8',
    );
    // A 500-day window makes the 2025 advisory fresh -> clean.
    const policyPath = join(dir, 'policy.json');
    await writeFile(
      policyPath,
      JSON.stringify({ criticalCveMaxAgeDays: 500, maxRiskScore: 100 }),
      'utf8',
    );
    const code = await runCli([
      '--ledger', ledgerPath, 'audit', '--ci',
      '--offline', fixturePath,
      '--policy', policyPath,
      '--now', NOW,
    ]);
    expect(code).toBe(0);
  });
});