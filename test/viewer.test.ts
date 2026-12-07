/**
 * Tests for the read-only local viewer (step 12).
 *
 * The HTTP tests start the real node:http server on an ephemeral port and
 * fetch pages with the global fetch — no external network involved.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_VIEWER_PORT,
  buildViewerModel,
  renderViewerHtml,
  startViewerServer,
  viewerStatus,
  type ViewerServer,
} from '../src/web/viewer.js';
import { Ledger, serializeLedger } from '../src/core/ledger.js';
import type { LedgerEvent } from '../src/core/ledger.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const EVENTS: LedgerEvent[] = [
  {
    type: 'pin',
    ts: '2024-01-01T00:00:00.000Z',
    pkg: 'lodash',
    version: '4.17.20',
    reason: 'transitive dependency of express middleware',
    ecosystem: 'npm',
  },
  {
    type: 'bump',
    ts: '2024-06-01T00:00:00.000Z',
    pkg: 'lodash',
    from: '4.17.20',
    to: '4.17.21',
    version: '4.17.21',
    planDigest: 'abc123',
  },
  {
    type: 'pin',
    ts: '2024-02-01T00:00:00.000Z',
    pkg: 'left-pad',
    version: '1.3.0',
    ecosystem: 'npm',
  },
  {
    type: 'reject',
    ts: '2024-03-01T00:00:00.000Z',
    pkg: 'left-pad',
    to: '2.0.0',
    detail: 'rewrite breaks our usage',
  },
];

const CHANGELOG = `# Changelog

## 4.17.21 - 2024-05-01

- fix: correct prototype pollution in merge
- feat: add toArray helper

## 4.17.22 - 2024-08-01

- Breaking change: drop support for Node 12
- security: patch CVE-2024-1111 in template escaping
`;

const ADVISORY = {
  id: 'GHSA-test-0001',
  aliases: ['CVE-2024-1111'],
  summary: 'prototype pollution in lodash',
  severity: 'high' as const,
  score: 7.5,
  ecosystem: 'npm' as const,
  fixedIn: '4.17.21',
  published: '2024-04-01T00:00:00.000Z',
  url: 'https://osv.dev/vulnerability/GHSA-test-0001',
};

// ---------------------------------------------------------------------------
// Pure model + rendering
// ---------------------------------------------------------------------------

describe('buildViewerModel', () => {
  it('builds packages with risk bands from ledger facts', () => {
    const ledger = Ledger.fromJSONL(serializeLedger(EVENTS));
    const model = buildViewerModel(ledger, {
      now: '2024-07-01T00:00:00.000Z',
      advisoriesFor: (pkg, version) =>
        pkg === 'lodash' && version === '4.17.21' ? [ADVISORY] : [],
      latestFor: (pkg) => (pkg === 'lodash' ? '4.17.22' : null),
    });

    expect(model.packages.map((p) => p.pkg)).toEqual(['left-pad', 'lodash']);
    const lodash = model.packages.find((p) => p.pkg === 'lodash');
    expect(lodash?.row.version).toBe('4.17.21');
    expect(lodash?.row.reason).toContain('transitive dependency');
    expect(lodash?.risk.band).toBe('moderate'); // advisory + age, no latest bump
    expect(model.unexplainedPins).toEqual(['left-pad']);
    expect(model.events).toHaveLength(4);
  });

  it('computes changelog diffs between the current pin and the latest version', () => {
    const ledger = Ledger.fromJSONL(serializeLedger(EVENTS));
    const model = buildViewerModel(ledger, {
      now: '2024-09-01T00:00:00.000Z',
      latestFor: () => '4.17.22',
      changelogFor: () => CHANGELOG,
    });
    const lodash = model.packages.find((p) => p.pkg === 'lodash');
    expect(lodash?.changelog).not.toBeNull();
    expect(lodash?.changelog?.counts.breaking).toBe(1);
    expect(lodash?.changelog?.counts.security).toBe(1);
    expect(lodash?.changelog?.summary).toContain('between 4.17.21 and 4.17.22');
  });

  it('omits changelog diffs when no changelog is available', () => {
    const ledger = Ledger.fromJSONL(serializeLedger(EVENTS));
    const model = buildViewerModel(ledger, {
      now: '2024-09-01T00:00:00.000Z',
      latestFor: () => '4.17.22',
    });
    const lodash = model.packages.find((p) => p.pkg === 'lodash');
    expect(lodash?.changelog).toBeNull();
  });
});

describe('renderViewerHtml', () => {
  it('renders risk bands, changelog diffs and the event history', () => {
    const ledger = Ledger.fromJSONL(serializeLedger(EVENTS));
    const model = buildViewerModel(ledger, {
      now: '2024-09-01T00:00:00.000Z',
      advisoriesFor: () => [ADVISORY],
      latestFor: () => '4.17.22',
      changelogFor: () => CHANGELOG,
    });
    const html = renderViewerHtml(model);

    expect(html).toContain('DepLedger');
    expect(html).toContain('lodash');
    expect(html).toContain('band-critical'); // advisory + breaking + age
    expect(html).toContain('Changelog diff 4.17.21 → 4.17.22');
    expect(html).toContain('drop support for Node 12');
    expect(html).toContain('Ledger history');
    expect(html).toContain('ev-bump');
    expect(html).toContain('ev-reject');
    expect(html).toContain('Unexplained pins: left-pad');
    expect(html).not.toContain('<script');
  });

  it('escapes untrusted ledger text', () => {
    const ledger = Ledger.fromJSONL(
      serializeLedger([
        {
          type: 'pin',
          ts: '2024-01-01T00:00:00.000Z',
          pkg: 'evil',
          version: '1.0.0',
          reason: '<script>alert(1)</script>',
        },
      ]),
    );
    const html = renderViewerHtml(buildViewerModel(ledger, { now: '2024-02-01T00:00:00.000Z' }));
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;');
  });

  it('renders an empty ledger gracefully', () => {
    const html = renderViewerHtml(
      buildViewerModel(new Ledger(), { now: '2024-01-01T00:00:00.000Z' }),
    );
    expect(html).toContain('No pinned packages');
    expect(html).toContain('No events');
    expect(html).toContain('All pins carry a reason.');
  });
});

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

describe('startViewerServer', () => {
  let dir: string;
  let ledgerPath: string;
  let viewer: ViewerServer;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'depledger-viewer-'));
    ledgerPath = join(dir, 'ledger.jsonl');
    await writeFile(ledgerPath, serializeLedger(EVENTS), 'utf8');
    viewer = await startViewerServer({
      ledgerPath,
      port: 0, // ephemeral port for tests
      facts: {
        now: '2024-09-01T00:00:00.000Z',
        advisoriesFor: () => [ADVISORY],
        latestFor: () => '4.17.22',
        changelogFor: () => CHANGELOG,
      },
    });
  });

  afterAll(async () => {
    await viewer.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the viewer page on the root path', async () => {
    const res = await fetch(`http://127.0.0.1:${viewer.port}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const body = await res.text();
    expect(body).toContain('DepLedger');
    expect(body).toContain('lodash');
    expect(body).toContain('Ledger history');
  });

  it('reflects ledger appends made after the server started', async () => {
    await writeFile(
      ledgerPath,
      serializeLedger([
        ...EVENTS,
        {
          type: 'note',
          ts: '2024-09-02T00:00:00.000Z',
          pkg: 'lodash',
          detail: 'watched for 5.0.0 release',
        },
      ]),
      'utf8',
    );
    const res = await fetch(`http://127.0.0.1:${viewer.port}/`);
    const body = await res.text();
    expect(body).toContain('watched for 5.0.0 release');
  });

  it('serves /index.html and rejects unknown paths', async () => {
    const index = await fetch(`http://127.0.0.1:${viewer.port}/index.html`);
    expect(index.status).toBe(200);
    const missing = await fetch(`http://127.0.0.1:${viewer.port}/secret`);
    expect(missing.status).toBe(404);
  });

  it('is read-only: non-GET requests are rejected', async () => {
    const res = await fetch(`http://127.0.0.1:${viewer.port}/`, {
      method: 'POST',
    });
    expect(res.status).toBe(405);
    const body = await res.text();
    expect(body).toContain('read-only');
  });

  it('renders an empty page when the ledger file is missing', async () => {
    const empty = await startViewerServer({
      ledgerPath: join(dir, 'does-not-exist.jsonl'),
      port: 0,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${empty.port}/`);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('No pinned packages');
    } finally {
      await empty.close();
    }
  });

  it('skips corrupt lines instead of failing the page', async () => {
    const corruptPath = join(dir, 'corrupt.jsonl');
    await writeFile(
      corruptPath,
      `${serializeLedger(EVENTS)}{not json at all\n`,
      'utf8',
    );
    const server = await startViewerServer({ ledgerPath: corruptPath, port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/`);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('lodash');
    } finally {
      await server.close();
    }
  });
});

describe('viewer constants', () => {
  it('defaults to port 4310 on loopback', () => {
    expect(DEFAULT_VIEWER_PORT).toBe(4310);
    expect(viewerStatus(4310, '127.0.0.1')).toContain('4310');
  });
});