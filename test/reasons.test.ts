import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Ledger,
  assertValidReason,
  lintReasons,
  lintReasonsJSONL,
  normalizeReason,
  recordPin,
  recordReason,
  ReasonError,
} from '../src/core/reasons.js';
import { runCli } from '../src/cli/main.js';

const TS1 = '2026-01-01T00:00:00.000Z';
const TS2 = '2026-02-01T00:00:00.000Z';

/** Temp dirs created by CLI tests; removed after each test. */
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'depledger-reasons-'));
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

describe('normalizeReason / assertValidReason', () => {
  it('trims and collapses whitespace in reasons', () => {
    expect(normalizeReason('  pinned  for\n  express  ')).toBe(
      'pinned for express',
    );
  });

  it('accepts a meaningful reason and returns it normalized', () => {
    expect(assertValidReason('  needed by express 4.x  ', 'express')).toBe(
      'needed by express 4.x',
    );
  });

  it('rejects a missing reason', () => {
    expect(() => assertValidReason(undefined, 'lodash')).toThrow(ReasonError);
    expect(() => assertValidReason(undefined, 'lodash')).toThrow(
      /--reason is required/,
    );
  });

  it('rejects a blank reason', () => {
    expect(() => assertValidReason('   ', 'lodash')).toThrow(ReasonError);
  });

  it('rejects a too-short reason with the minimum in the message', () => {
    expect(() => assertValidReason('ok', 'lodash')).toThrow(
      /too short \(2 chars, minimum 8\)/,
    );
  });
});

describe('recordPin / recordReason', () => {
  it('builds a validated pin event carrying the reason', () => {
    const event = recordPin({
      pkg: 'lodash',
      version: '4.17.21',
      reason: 'transitive dep of express; must stay on 4.x',
      ts: TS1,
    });
    expect(event).toMatchObject({
      type: 'pin',
      pkg: 'lodash',
      version: '4.17.21',
      reason: 'transitive dep of express; must stay on 4.x',
      ts: TS1,
    });
    // The event survives ledger validation.
    const ledger = new Ledger();
    expect(() => ledger.add(event)).not.toThrow();
  });

  it('refuses to build a pin event without a valid reason', () => {
    expect(() =>
      recordPin({ pkg: 'lodash', version: '4.17.21', reason: '', ts: TS1 }),
    ).toThrow(ReasonError);
  });

  it('records a reason for an existing pin as a note event', () => {
    const event = recordReason({
      pkg: 'lodash',
      reason: 'kept for the express transitive chain',
      ts: TS2,
    });
    expect(event.type).toBe('note');
    expect(event.reason).toBe('kept for the express transitive chain');
    const ledger = Ledger.fromJSONL(
      `${JSON.stringify({ type: 'pin', ts: TS1, pkg: 'lodash', version: '4.17.21' })}\n`,
    );
    ledger.add(event);
    // The note explains the pin: lint no longer flags it.
    expect(lintReasons(ledger).hasUnexplainedPins).toBe(false);
  });
});

describe('lintReasons', () => {
  it('flags a pin that has no reason at all', () => {
    const ledger = Ledger.fromJSONL(
      `${JSON.stringify({ type: 'pin', ts: TS1, pkg: 'lodash', version: '4.17.21' })}\n`,
    );
    const result = lintReasons(ledger);
    expect(result.hasUnexplainedPins).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      kind: 'missing-reason',
      pkg: 'lodash',
      version: '4.17.21',
    });
    expect(result.findings[0]?.message).toContain('pin add lodash');
  });

  it('passes when every pin carries a reason', () => {
    const ledger = Ledger.fromJSONL(
      `${JSON.stringify({
        type: 'pin',
        ts: TS1,
        pkg: 'lodash',
        version: '4.17.21',
        reason: 'transitive dep of express; must stay on 4.x',
      })}\n`,
    );
    const result = lintReasons(ledger);
    expect(result.hasUnexplainedPins).toBe(false);
    expect(result.findings).toHaveLength(0);
  });

  it('flags only the unexplained pin when one of two lacks a reason', () => {
    const ledger = Ledger.fromJSONL(
      [
        {
          type: 'pin',
          ts: TS1,
          pkg: 'lodash',
          version: '4.17.21',
          reason: 'transitive dep of express; must stay on 4.x',
        },
        { type: 'pin', ts: TS1, pkg: 'minimist', version: '1.2.8' },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const result = lintReasons(ledger);
    expect(result.hasUnexplainedPins).toBe(true);
    expect(result.findings.map((f) => f.pkg)).toEqual(['minimist']);
  });

  it('flags a bumped package that never carried a reason', () => {
    const ledger = Ledger.fromJSONL(
      `${JSON.stringify({
        type: 'bump',
        ts: TS1,
        pkg: 'left-pad',
        from: '1.0.0',
        to: '1.1.0',
      })}\n`,
    );
    const result = lintReasons(ledger);
    expect(result.hasUnexplainedPins).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      kind: 'missing-reason',
      pkg: 'left-pad',
    });
  });

  it('does not flag packages with only free-form note events', () => {
    const ledger = Ledger.fromJSONL(
      `${JSON.stringify({
        type: 'note',
        ts: TS1,
        pkg: 'left-pad',
        detail: 'watching upstream for a security fix',
      })}\n`,
    );
    expect(lintReasons(ledger).findings).toHaveLength(0);
  });

  it('flags a thin reason as weak-reason but not as unexplained', () => {
    const ledger = Ledger.fromJSONL(
      `${JSON.stringify({
        type: 'pin',
        ts: TS1,
        pkg: 'chalk',
        version: '5.0.0',
        reason: 'ok',
      })}\n`,
    );
    const result = lintReasons(ledger);
    expect(result.hasUnexplainedPins).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      kind: 'weak-reason',
      pkg: 'chalk',
      reason: 'ok',
    });
  });

  it('honours ignoreWeak and a custom minLength', () => {
    const text = `${JSON.stringify({
      type: 'pin',
      ts: TS1,
      pkg: 'chalk',
      version: '5.0.0',
      reason: 'ok',
    })}\n`;
    expect(lintReasonsJSONL(text, { ignoreWeak: true }).findings).toHaveLength(0);
    expect(
      lintReasonsJSONL(text, { minLength: 2 }).findings,
    ).toHaveLength(0);
    expect(
      lintReasonsJSONL(text, { minLength: 10 }).findings[0],
    ).toMatchObject({ kind: 'weak-reason' });
  });
});

describe('CLI: pin add / pin lint', () => {
  it('pin add writes a pin event with its reason to the ledger file', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');

    const code = await runCli([
      'pin',
      'add',
      'lodash',
      '--pin-version',
      '4.17.21',
      '--reason',
      'transitive dep of express; must stay on 4.x',
      '--ts',
      TS1,
      '--ledger',
      ledgerPath,
    ]);
    expect(code).toBe(0);

    const text = await readFile(ledgerPath, 'utf8');
    const ledger = Ledger.fromJSONL(text);
    expect(ledger.size).toBe(1);
    expect(ledger.all()[0]).toMatchObject({
      type: 'pin',
      pkg: 'lodash',
      version: '4.17.21',
      reason: 'transitive dep of express; must stay on 4.x',
    });
    expect(lintReasons(ledger).hasUnexplainedPins).toBe(false);
  });

  it('pin add refuses a missing reason and never touches the ledger', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');

    // commander's requiredOption rejects a missing --reason: the error is
    // surfaced as a non-zero exit code and the ledger file is never created.
    const missingReason = await runCli([
      'pin',
      'add',
      'lodash',
      '--pin-version',
      '4.17.21',
      '--ledger',
      ledgerPath,
    ]);
    expect(missingReason).toBe(1);
    await expect(readFile(ledgerPath, 'utf8')).rejects.toThrow();

    // A too-short reason is rejected by the core rule.
    const code = await runCli([
      'pin',
      'add',
      'lodash',
      '--pin-version',
      '4.17.21',
      '--reason',
      'no',
      '--ledger',
      ledgerPath,
    ]);
    expect(code).toBe(1);
    await expect(readFile(ledgerPath, 'utf8')).rejects.toThrow();
  });

  it('pin lint exits 1 for unexplained pins and 0 once explained', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');

    // Seed an unexplained pin directly in the ledger file.
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, '.depledger'), { recursive: true });
    await writeFile(
      ledgerPath,
      `${JSON.stringify({ type: 'pin', ts: TS1, pkg: 'lodash', version: '4.17.21' })}\n`,
      'utf8',
    );

    expect(await runCli(['pin', 'lint', '--ledger', ledgerPath])).toBe(1);

    // Explain the pin via the CLI, then lint again.
    expect(
      await runCli([
        'pin',
        'add',
        'lodash',
        '--pin-version',
        '4.17.21',
        '--reason',
        'transitive dep of express; must stay on 4.x',
        '--ts',
        TS2,
        '--ledger',
        ledgerPath,
      ]),
    ).toBe(0);

    const explained = await runCli(['pin', 'lint', '--ledger', ledgerPath]);
    expect(explained).toBe(0);
  });

  it('pin lint --json emits one finding per line', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, '.depledger'), { recursive: true });
    await writeFile(
      ledgerPath,
      `${JSON.stringify({ type: 'pin', ts: TS1, pkg: 'lodash', version: '4.17.21' })}\n`,
      'utf8',
    );

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli([
        'pin',
        'lint',
        '--json',
        '--ledger',
        ledgerPath,
      ]);
      expect(code).toBe(1);
    } finally {
      process.stdout.write = origWrite;
    }

    const lines = chunks.join('').split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(1);
    const finding = JSON.parse(lines[0] ?? '{}');
    expect(finding).toMatchObject({ kind: 'missing-reason', pkg: 'lodash' });
  });
});