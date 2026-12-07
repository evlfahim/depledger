import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DataSourceError,
  OfflineDataSource,
  osvQueryRequest,
  normalizeSeverity,
  npmPackumentRequest,
  npmRegistryUrl,
  parseNpmPackument,
  parseOsvResponse,
  type Advisory,
  type DataSource,
  type HttpRequest,
  type HttpResponse,
  type OfflineFixture,
  type PackageInfo,
} from '../src/core/adapters.js';
import { NpmRegistrySource, OsvSource } from '../src/core/live.js';
import { DiskCache, cacheFileName } from '../src/core/cache.js';
import {
  CachingDataSource,
  advisoryCacheKey,
  packageCacheKey,
} from '../src/core/caching.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

function loadFixture(): OfflineFixture {
  return JSON.parse(readFileSync(join(fixturesDir, 'offline-data.json'), 'utf8')) as OfflineFixture;
}

/** A fetcher that serves canned responses and records every request. */
class FakeFetcher {
  readonly requests: string[] = [];
  constructor(private readonly responses: Map<string, HttpResponse>) {}

  async fetch(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req.url);
    const res = this.responses.get(req.url);
    if (!res) {
      throw new Error(`FakeFetcher has no canned response for ${req.url}`);
    }
    return res;
  }
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'depledger-adapters-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// Request builders (pure)
// ---------------------------------------------------------------------------

describe('request builders', () => {
  it('builds an npm packument URL, encoding scoped names', () => {
    expect(npmRegistryUrl('lodash')).toBe('https://registry.npmjs.org/lodash');
    expect(npmRegistryUrl('@scope/pkg')).toBe('https://registry.npmjs.org/@scope%2fpkg');
    const req = npmPackumentRequest('lodash');
    expect(req.method).toBe('GET');
    expect(req.headers['accept']).toBe('application/json');
    expect(req.body).toBeNull();
  });

  it('builds an OSV query request with the right ecosystem mapping', () => {
    const npmReq = osvQueryRequest('npm', 'lodash', '4.17.20');
    expect(npmReq.method).toBe('POST');
    expect(npmReq.url).toBe('https://api.osv.dev/v1/query');
    expect(JSON.parse(npmReq.body ?? '')).toEqual({
      package: { name: 'lodash', ecosystem: 'npm' },
      version: '4.17.20',
    });
    const pypiReq = osvQueryRequest('pypi', 'requests', '2.30.0');
    expect(JSON.parse(pypiReq.body ?? '').package.ecosystem).toBe('PyPI');
  });
});

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

describe('parseNpmPackument', () => {
  it('extracts versions, latest tag and deprecation flags', () => {
    const text = JSON.stringify({
      'dist-tags': { latest: '2.0.0' },
      versions: {
        '1.0.0': {},
        '2.0.0': { deprecated: 'use 3.x' },
      },
    });
    const info = parseNpmPackument('Some-Pkg', text);
    expect(info.ecosystem).toBe('npm');
    expect(info.name).toBe('some-pkg');
    expect(info.latest).toBe('2.0.0');
    expect(info.versions.map((v) => v.version)).toEqual(['1.0.0', '2.0.0']);
    expect(info.versions[0]?.deprecated).toBe(false);
    expect(info.versions[1]?.deprecated).toBe(true);
  });

  it('throws DataSourceError on invalid JSON or missing versions', () => {
    expect(() => parseNpmPackument('x', 'not json')).toThrow(DataSourceError);
    expect(() => parseNpmPackument('x', '{}')).toThrow(DataSourceError);
  });
});

describe('parseOsvResponse', () => {
  it('normalizes advisories and sorts newest first', () => {
    const text = JSON.stringify({
      vulns: [
        {
          id: 'GHSA-older',
          aliases: ['CVE-2020-1'],
          summary: 'older issue',
          severity: [{ type: 'LOW', score: '3.1' }],
          published: '2020-01-01T00:00:00Z',
          affected: [{ events: [{ introduced: '1.0.0' }, { fixed: '1.5.0' }] }],
        },
        {
          id: 'GHSA-newer',
          summary: 'newer issue',
          severity: [{ type: 'CRITICAL', score: '9.8' }],
          published: '2024-06-01T00:00:00Z',
          affected: [{ events: [{ fixed: '2.0.0' }] }],
        },
      ],
    });
    const advisories = parseOsvResponse('npm', text);
    expect(advisories).toHaveLength(2);
    expect(advisories[0]?.id).toBe('GHSA-newer');
    expect(advisories[0]?.severity).toBe('critical');
    expect(advisories[0]?.score).toBe(9.8);
    expect(advisories[0]?.fixedIn).toBe('2.0.0');
    expect(advisories[1]?.aliases).toEqual(['CVE-2020-1']);
    expect(advisories[1]?.fixedIn).toBe('1.5.0');
    expect(advisories[1]?.url).toContain('osv.dev');
  });

  it('handles an empty vulns list and missing fields', () => {
    expect(parseOsvResponse('npm', '{"vulns":[]}')).toEqual([]);
    const advisories = parseOsvResponse('npm', '{"vulns":[{"id":"X"}]}');
    expect(advisories[0]?.severity).toBe('unknown');
    expect(advisories[0]?.fixedIn).toBeNull();
  });
});

describe('normalizeSeverity', () => {
  it('maps OSV severity strings and falls back to unknown', () => {
    expect(normalizeSeverity('CRITICAL')).toBe('critical');
    expect(normalizeSeverity('high')).toBe('high');
    expect(normalizeSeverity('moderate')).toBe('moderate');
    expect(normalizeSeverity('medium')).toBe('moderate');
    expect(normalizeSeverity('low')).toBe('low');
    expect(normalizeSeverity(undefined)).toBe('unknown');
    expect(normalizeSeverity('weird')).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// Live adapters with a fake fetcher (no network)
// ---------------------------------------------------------------------------

describe('NpmRegistrySource', () => {
  it('parses the packument and merges publish times', async () => {
    const fetcher = new FakeFetcher(
      new Map([
        [
          'https://registry.npmjs.org/lodash',
          {
            status: 200,
            body: JSON.stringify({
              'dist-tags': { latest: '4.17.21' },
              versions: { '4.17.20': {}, '4.17.21': {} },
            }),
          },
        ],
        [
          'https://registry.npmjs.org/lodash/../lodash',
          {
            status: 200,
            body: JSON.stringify({
              modified: '2021-03-01T00:00:00.000Z',
              time: {
                modified: '2021-03-01T00:00:00.000Z',
                '4.17.20': '2020-08-14T18:00:00.000Z',
                '4.17.21': '2021-02-15T00:00:00.000Z',
              },
            }),
          },
        ],
      ]),
    );
    const source = new NpmRegistrySource((req) => fetcher.fetch(req));
    const info = await source.getPackage('npm', 'lodash');
    expect(info?.latest).toBe('4.17.21');
    expect(info?.versions.find((v) => v.version === '4.17.20')?.publishedAt).toBe(
      '2020-08-14T18:00:00.000Z',
    );
    expect(fetcher.requests).toHaveLength(2);
  });

  it('returns null on 404 and throws on server errors', async () => {
    const notFound = new FakeFetcher(
      new Map([['https://registry.npmjs.org/nope', { status: 404, body: '' }]]),
    );
    await expect(new NpmRegistrySource((r) => notFound.fetch(r)).getPackage('npm', 'nope')).resolves.toBeNull();

    const serverError = new FakeFetcher(
      new Map([['https://registry.npmjs.org/broken', { status: 500, body: 'oops' }]]),
    );
    await expect(
      new NpmRegistrySource((r) => serverError.fetch(r)).getPackage('npm', 'broken'),
    ).rejects.toThrow(DataSourceError);
  });

  it('refuses non-npm ecosystems', async () => {
    const fetcher = new FakeFetcher(new Map());
    await expect(
      new NpmRegistrySource((r) => fetcher.fetch(r)).getPackage('pypi', 'requests'),
    ).rejects.toThrow(DataSourceError);
  });
});

describe('OsvSource', () => {
  it('queries and normalizes advisories', async () => {
    const fetcher = new FakeFetcher(
      new Map([
        [
          'https://api.osv.dev/v1/query',
          {
            status: 200,
            body: JSON.stringify({
              vulns: [
                {
                  id: 'GHSA-xxxx',
                  summary: 'bad',
                  severity: [{ type: 'HIGH', score: '7.5' }],
                  published: '2023-01-01T00:00:00Z',
                  affected: [{ events: [{ fixed: '1.2.3' }] }],
                },
              ],
            }),
          },
        ],
      ]),
    );
    const source = new OsvSource((req) => fetcher.fetch(req));
    const advisories = await source.getAdvisories('npm', 'lodash', '4.17.20');
    expect(advisories).toHaveLength(1);
    expect(advisories[0]?.id).toBe('GHSA-xxxx');
    expect(advisories[0]?.fixedIn).toBe('1.2.3');
  });

  it('returns [] on 404 (no known vulns)', async () => {
    const fetcher = new FakeFetcher(
      new Map([['https://api.osv.dev/v1/query', { status: 404, body: '' }]]),
    );
    await expect(
      new OsvSource((r) => fetcher.fetch(r)).getAdvisories('npm', 'clean', '1.0.0'),
    ).resolves.toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Offline fixture mode
// ---------------------------------------------------------------------------

describe('OfflineDataSource', () => {
  it('serves fixture packages and advisories without any network', async () => {
    const source: DataSource = new OfflineDataSource(loadFixture());
    expect(source.kind).toBe('offline');

    const lodash = await source.getPackage('npm', 'lodash');
    expect(lodash?.latest).toBe('4.17.21');
    expect(lodash?.versions).toHaveLength(2);

    const requests = await source.getAdvisories('npm', 'lodash', '4.17.20');
    expect(requests.map((a) => a.id)).toEqual(['GHSA-35jh-r3h4-6jhm', 'GHSA-p6mc-m468-83gg']);
    expect(requests[1]?.severity).toBe('critical');

    const pypi = await source.getAdvisories('pypi', 'requests', '2.30.0');
    expect(pypi[0]?.fixedIn).toBe('2.31.0');
  });

  it('returns null/[] for unknown packages and versions', async () => {
    const source = new OfflineDataSource(loadFixture());
    await expect(source.getPackage('npm', 'unknown')).resolves.toBeNull();
    await expect(source.getAdvisories('npm', 'lodash', '9.9.9')).resolves.toEqual([]);
  });

  it('is case-insensitive on names', async () => {
    const source = new OfflineDataSource(loadFixture());
    await expect(source.getPackage('npm', 'LoDaSh')).resolves.not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Disk cache
// ---------------------------------------------------------------------------

describe('DiskCache', () => {
  it('round-trips values and expires stale entries', async () => {
    const dir = await makeTempDir();
    const cache = new DiskCache<{ a: number }>({ dir, maxAgeMs: 1000 });
    const now = 1_700_000_000_000;
    await cache.set('k1', { a: 1 }, now);
    expect(await cache.get('k1', now)).toEqual({ a: 1 });
    // Within TTL.
    expect(await cache.get('k1', now + 999)).toEqual({ a: 1 });
    // Past TTL.
    expect(await cache.get('k1', now + 1001)).toBeNull();
    // Missing key.
    expect(await cache.get('nope', now)).toBeNull();
    // The file exists on disk with the envelope shape.
    const raw = JSON.parse(await readFile(join(dir, cacheFileName('k1')), 'utf8'));
    expect(raw.key).toBe('k1');
    expect(raw.value).toEqual({ a: 1 });
    expect(typeof raw.storedAt).toBe('string');
  });

  it('treats corrupt files as misses and supports delete/keys', async () => {
    const dir = await makeTempDir();
    const cache = new DiskCache<number>({ dir });
    await cache.set('a', 1);
    await cache.set('b', 2);
    // Corrupt one file.
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, cacheFileName('a')), '{{{not json');
    expect(await cache.get('a')).toBeNull();
    expect((await cache.keys()).sort()).toEqual(['b']);
    await cache.delete('b');
    expect(await cache.get('b')).toBeNull();
    await cache.delete('b'); // idempotent
  });
});

// ---------------------------------------------------------------------------
// CachingDataSource
// ---------------------------------------------------------------------------

describe('CachingDataSource', () => {
  it('serves the second read from cache, not the inner source', async () => {
    const dir = await makeTempDir();
    const cache = new DiskCache<PackageInfo | null | Advisory[]>({ dir });
    let innerCalls = 0;
    const inner: DataSource = {
      kind: 'offline',
      async getPackage(_eco, _name) {
        innerCalls++;
        return { ecosystem: 'npm', name: 'lodash', latest: '4.17.21', versions: [] };
      },
      async getAdvisories(_eco, _name, _ver) {
        innerCalls++;
        return [] as Advisory[];
      },
    };
    const source = new CachingDataSource(inner, cache);
    expect(source.kind).toBe('offline');

    const first = await source.getPackage('npm', 'lodash');
    const second = await source.getPackage('npm', 'lodash');
    expect(first).toEqual(second);
    expect(innerCalls).toBe(1);

    // Advisories are cached too.
    await source.getAdvisories('npm', 'lodash', '4.17.20');
    await source.getAdvisories('npm', 'lodash', '4.17.20');
    expect(innerCalls).toBe(2);

    // Cache keys are predictable.
    expect(await cache.has(packageCacheKey('npm', 'lodash'))).toBe(true);
    expect(await cache.has(advisoryCacheKey('npm', 'lodash', '4.17.20'))).toBe(true);
  });

  it('caches null results so misses are not re-fetched', async () => {
    const dir = await makeTempDir();
    const cache = new DiskCache<PackageInfo | null | Advisory[]>({ dir });
    let calls = 0;
    const inner: DataSource = {
      kind: 'offline',
      async getPackage() {
        calls++;
        return null;
      },
      async getAdvisories() {
        return [];
      },
    };
    const source = new CachingDataSource(inner, cache);
    await expect(source.getPackage('npm', 'ghost')).resolves.toBeNull();
    await expect(source.getPackage('npm', 'ghost')).resolves.toBeNull();
    expect(calls).toBe(1);
  });

  it('works end-to-end with the offline fixture source', async () => {
    const dir = await makeTempDir();
    const cache = new DiskCache<PackageInfo | null | Advisory[]>({ dir });
    const source = new CachingDataSource(new OfflineDataSource(loadFixture()), cache);
    const advisories = await source.getAdvisories('npm', 'lodash', '4.17.20');
    expect(advisories.map((a) => a.id)).toHaveLength(2);
    // Second call hits the cache; delete the cache dir contents to prove it.
    await rm(dir, { recursive: true, force: true });
    tempDirs.length = 0;
    const again = await source.getAdvisories('npm', 'lodash', '4.17.20');
    expect(again.map((a) => a.id)).toHaveLength(2);
  });
});