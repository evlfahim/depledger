import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/core/ledger.js';
import {
  ageDays,
  buildReportRows,
  escapeHtml,
  lastPinTs,
  renderHtml,
  renderMarkdown,
  renderReport,
  worstSeverity,
  type ReportFacts,
} from '../src/core/report.js';
import type { Advisory } from '../src/core/adapters.js';
import { runCli } from '../src/cli/main.js';

const NOW = '2026-03-01T00:00:00.000Z';

/** Temp dirs created by CLI tests; removed after each test. */
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'depledger-report-'));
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

function advisory(
  id: string,
  severity: Advisory['severity'],
): Advisory {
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

/** A ledger with three pinned packages and one unexplained pin. */
function sampleLedger(): Ledger {
  const ledger = new Ledger();
  ledger.addRaw({
    type: 'pin',
    ts: '2025-01-01T00:00:00.000Z',
    pkg: 'lodash',
    version: '4.17.20',
    reason: 'transitive requirement of express middleware',
  });
  ledger.addRaw({
    type: 'pin',
    ts: '2026-02-20T00:00:00.000Z',
    pkg: 'express',
    version: '4.18.2',
    reason: 'http server for the local viewer',
  });
  ledger.addRaw({
    type: 'pin',
    ts: '2025-06-01T00:00:00.000Z',
    pkg: 'undici',
    version: '5.28.0',
  });
  return ledger;
}

const FACTS: ReportFacts = {
  now: NOW,
  advisoriesFor: (pkg, version) => {
    if (pkg === 'lodash' && version === '4.17.20') {
      return [advisory('GHSA-test-lodash', 'high')];
    }
    return [];
  },
  latestFor: (pkg) => {
    if (pkg === 'lodash') return '5.0.0';
    if (pkg === 'express') return '4.19.0';
    return null;
  },
  coveredByTests: (pkg) => pkg === 'express',
};

describe('ageDays / lastPinTs / worstSeverity', () => {
  it('computes whole days between two timestamps', () => {
    expect(ageDays('2026-02-27T00:00:00.000Z', NOW)).toBe(2);
    expect(ageDays(NOW, NOW)).toBe(0);
  });

  it('clamps negative deltas to zero', () => {
    expect(ageDays('2026-03-02T00:00:00.000Z', NOW)).toBe(0);
  });

  it('finds the timestamp of the latest version-bearing event', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2025-01-01T00:00:00.000Z',
      pkg: 'x',
      version: '1.0.0',
      reason: 'initial pin for testing purposes',
    });
    ledger.addRaw({
      type: 'bump',
      ts: '2025-06-01T00:00:00.000Z',
      pkg: 'x',
      from: '1.0.0',
      to: '1.1.0',
    });
    ledger.addRaw({
      type: 'note',
      ts: '2026-01-01T00:00:00.000Z',
      pkg: 'x',
      detail: 'just a note',
    });
    expect(lastPinTs(ledger.forPackage('x'))).toBe('2025-06-01T00:00:00.000Z');
  });

  it('picks the worst severity across advisories', () => {
    expect(
      worstSeverity([
        advisory('A', 'low'),
        advisory('B', 'critical'),
        advisory('C', 'moderate'),
      ]),
    ).toBe('critical');
    expect(worstSeverity([])).toBeNull();
  });
});

describe('buildReportRows', () => {
  it('includes only pinned packages, sorted by name', () => {
    const rows = buildReportRows(sampleLedger(), FACTS);
    expect(rows.map((r) => r.pkg)).toEqual(['express', 'lodash', 'undici']);
  });

  it('computes age, advisories, worst severity and risk band per row', () => {
    const rows = buildReportRows(sampleLedger(), FACTS);
    const lodash = rows.find((r) => r.pkg === 'lodash');
    expect(lodash).toBeDefined();
    expect(lodash?.version).toBe('4.17.20');
    expect(lodash?.ageDays).toBe(424); // 2025-01-01 -> 2026-03-01
    expect(lodash?.advisories).toHaveLength(1);
    expect(lodash?.worstSeverity).toBe('high');
    expect(lodash?.risk.band).toBe('high'); // major bump + high CVE + stale pin
    expect(lodash?.reason).toBe('transitive requirement of express middleware');

    const undici = rows.find((r) => r.pkg === 'undici');
    expect(undici?.reason).toBeNull();
    expect(undici?.advisories).toHaveLength(0);
    expect(undici?.worstSeverity).toBeNull();
  });

  it('scores a pin against itself when no latest version is known', () => {
    const rows = buildReportRows(sampleLedger(), { now: NOW });
    const undici = rows.find((r) => r.pkg === 'undici');
    expect(undici?.risk.from).toBe('5.28.0');
    expect(undici?.risk.to).toBe('5.28.0');
    expect(undici?.risk.bump).toBe('none');
  });
});

describe('renderMarkdown', () => {
  it('renders a stable markdown table (snapshot)', () => {
    const rows = buildReportRows(sampleLedger(), FACTS);
    const md = renderMarkdown(rows, { generatedAt: NOW });
    expect(md).toMatchInlineSnapshot(`
      "# DepLedger report

      | Package | Version | Reason | Age | CVEs | Risk |
      | --- | --- | --- | --- | --- | --- |
      | express | 4.18.2 | http server for the local viewer | 9d | 0 | low (12.3) |
      | lodash | 4.17.20 | transitive requirement of express middleware | 424d | 1 (high) | high (67.5) |
      | undici | 5.28.0 | _unexplained_ | 273d | 0 | low (11.2) |
      "
    `);
  });

  it('renders an empty-table placeholder when there are no pins', () => {
    const md = renderMarkdown([], { title: 'Empty report' });
    expect(md).toContain('# Empty report');
    expect(md).toContain('_no pinned packages_');
  });

  it('escapes pipes inside reasons', () => {
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2026-01-01T00:00:00.000Z',
      pkg: 'weird',
      version: '1.0.0',
      reason: 'pinned for a|b reason',
    });
    const rows = buildReportRows(ledger, { now: NOW });
    expect(renderMarkdown(rows)).toContain('pinned for a\\|b reason');
  });
});

describe('renderHtml', () => {
  it('renders a standalone HTML document (snapshot)', () => {
    const rows = buildReportRows(sampleLedger(), FACTS);
    const html = renderHtml(rows, { title: 'DepLedger report' });
    expect(html).toMatchInlineSnapshot(`
      "<!doctype html>
      <html lang="en">
      <head>
        <meta charset="utf-8">
        <title>DepLedger report</title>
        <style>
          body { font-family: system-ui, sans-serif; margin: 2rem; color: #1a1a2e; }
          table { border-collapse: collapse; width: 100%; }
          th, td { border: 1px solid #ccc; padding: 0.4rem 0.6rem; text-align: left; }
          th { background: #16213e; color: #fff; }
          .band-low { background: #f0fff4; }
          .band-moderate { background: #fffbe6; }
          .band-high { background: #fff3e0; }
          .band-critical { background: #fdecea; }
        </style>
      </head>
      <body>
        <h1>DepLedger report</h1>
        <table>
          <thead>
            <tr><th>Package</th><th>Version</th><th>Reason</th><th>Age</th><th>CVEs</th><th>Risk</th></tr>
          </thead>
          <tbody>
            <tr class="band-low">
              <td>express</td>
              <td>4.18.2</td>
              <td>http server for the local viewer</td>
              <td>9d</td>
              <td>0</td>
              <td>low (12.3)</td>
            </tr>
            <tr class="band-high">
              <td>lodash</td>
              <td>4.17.20</td>
              <td>transitive requirement of express middleware</td>
              <td>424d</td>
              <td>1 (high)</td>
              <td>high (67.5)</td>
            </tr>
            <tr class="band-low">
              <td>undici</td>
              <td>5.28.0</td>
              <td><em>unexplained</em></td>
              <td>273d</td>
              <td>0</td>
              <td>low (11.2)</td>
            </tr>
          </tbody>
        </table>
      </body>
      </html>
      "
    `);
  });

  it('escapes HTML in reasons and package names', () => {
    expect(escapeHtml('<script>alert("x&y")</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;',
    );
    const ledger = new Ledger();
    ledger.addRaw({
      type: 'pin',
      ts: '2026-01-01T00:00:00.000Z',
      pkg: 'evil',
      version: '1.0.0',
      reason: '<b>bold</b> & dangerous',
    });
    const html = renderHtml(buildReportRows(ledger, { now: NOW }));
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt; &amp; dangerous');
    expect(html).not.toContain('<b>bold</b>');
  });

  it('renders an empty-table placeholder when there are no pins', () => {
    const html = renderHtml([]);
    expect(html).toContain('<em>no pinned packages</em>');
  });
});

describe('renderReport', () => {
  it('produces rows plus both renderings in one call', () => {
    const report = renderReport(sampleLedger(), FACTS);
    expect(report.rows).toHaveLength(3);
    expect(report.markdown).toContain('| lodash |');
    expect(report.html).toContain('<td>lodash</td>');
  });
});

describe('CLI: depledger report', () => {
  it('writes a markdown report file from a ledger on disk', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');
    const outPath = join(dir, 'report.md');

    const addCode = await runCli([
      '--ledger',
      ledgerPath,
      'pin',
      'add',
      'lodash',
      '--pin-version',
      '4.17.20',
      '--reason',
      'transitive requirement of express middleware',
      '--ts',
      '2025-01-01T00:00:00.000Z',
    ]);
    expect(addCode).toBe(0);

    const code = await runCli([
      '--ledger',
      ledgerPath,
      'report',
      '--format',
      'markdown',
      '--out',
      outPath,
      '--now',
      NOW,
    ]);
    expect(code).toBe(0);

    const md = await readFile(outPath, 'utf8');
    expect(md).toContain('# DepLedger report');
    expect(md).toContain('| lodash | 4.17.20 |');
    expect(md).toContain('transitive requirement of express middleware');
    expect(md).toContain('424d');
  });

  it('emits NDJSON rows with --json', async () => {
    const dir = await makeTempDir();
    const ledgerPath = join(dir, 'ledger.jsonl');
    await runCli([
      '--ledger',
      ledgerPath,
      'pin',
      'add',
      'express',
      '--pin-version',
      '4.18.2',
      '--reason',
      'http server for the local viewer',
      '--ts',
      '2026-02-20T00:00:00.000Z',
    ]);

    // Capture stdout while running the command in-process.
    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli([
        '--json',
        '--ledger',
        ledgerPath,
        'report',
        '--now',
        NOW,
      ]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = originalWrite;
    }

    const lines = chunks.join('').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    const row = JSON.parse(lines[0] ?? '{}') as {
      pkg: string;
      version: string;
      reason: string;
      ageDays: number;
      risk: { band: string };
    };
    expect(row.pkg).toBe('express');
    expect(row.version).toBe('4.18.2');
    expect(row.ageDays).toBe(9);
    expect(row.risk.band).toBe('low');
  });
});