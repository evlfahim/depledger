import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OfflineChangelogSource,
  HttpChangelogSource,
  classifyEntry,
  changelogDiff,
  diffChangelog,
  parseChangelog,
  parseGitHubCompare,
  type ChangelogRelease,
} from '../src/core/changelog.js';
import { DataSourceError, type HttpRequest, type HttpResponse } from '../src/core/adapters.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

function loadFixtureChangelog(): string {
  return readFileSync(join(fixturesDir, 'CHANGELOG.md'), 'utf8');
}

// ---------------------------------------------------------------------------
// classifyEntry
// ---------------------------------------------------------------------------

describe('classifyEntry', () => {
  it('classifies conventional commit prefixes', () => {
    expect(classifyEntry('feat: add streaming parser')).toBe('feat');
    expect(classifyEntry('fix(scope): correct edge case')).toBe('fix');
    expect(classifyEntry('chore: bump deps')).toBe('other');
  });

  it('classifies breaking changes via "!" and keywords', () => {
    expect(classifyEntry('feat!: drop Node 16 support')).toBe('breaking');
    expect(classifyEntry('BREAKING CHANGE: legacyFetch removed')).toBe('breaking');
    expect(classifyEntry('Remove the deprecated legacyFetch export')).toBe('breaking');
  });

  it('classifies security entries', () => {
    expect(classifyEntry('Fix CVE-2026-12345: prototype pollution')).toBe('security');
    expect(classifyEntry('Patch a security vulnerability in option merging')).toBe('security');
  });

  it('breaking wins over security, security wins over feat/fix', () => {
    expect(classifyEntry('BREAKING: security fix changes API')).toBe('breaking');
    expect(classifyEntry('security: fix XSS in renderer')).toBe('security');
  });

  it('classifies feat and fix by keyword', () => {
    expect(classifyEntry('Add --offline flag to skip network calls')).toBe('feat');
    expect(classifyEntry('Fix version comparison for prereleases')).toBe('fix');
    expect(classifyEntry('Update documentation links')).toBe('other');
  });
});

// ---------------------------------------------------------------------------
// parseChangelog
// ---------------------------------------------------------------------------

describe('parseChangelog', () => {
  it('parses the committed fixture into releases, newest first', () => {
    const releases = parseChangelog(loadFixtureChangelog());
    expect(releases.map((r) => r.version)).toEqual([
      '2.0.0',
      '1.5.0',
      '1.4.2',
      '1.4.1',
      '1.4.0',
    ]);
  });

  it('captures release dates from headings', () => {
    const releases = parseChangelog(loadFixtureChangelog());
    expect(releases[0]?.date).toBe('2026-05-01');
    expect(releases[1]?.date).toBe('2026-02-10');
  });

  it('classifies entries within a release', () => {
    const releases = parseChangelog(loadFixtureChangelog());
    const v2 = releases[0];
    const kinds = v2?.entries.map((e) => e.kind) ?? [];
    expect(kinds).toContain('breaking');
    expect(kinds).toContain('security');
    expect(kinds).toContain('feat');
    expect(v2?.entries.filter((e) => e.kind === 'breaking')).toHaveLength(2);
  });

  it('strips markdown noise from entry text', () => {
    const releases = parseChangelog(loadFixtureChangelog());
    const texts = releases[0]?.entries.map((e) => e.text) ?? [];
    expect(texts.some((t) => t.startsWith('**'))).toBe(false);
    expect(texts.some((t) => t.includes('**'))).toBe(false);
  });

  it('skips non-version headings like Unreleased', () => {
    const text = [
      '# Changelog',
      '## [Unreleased]',
      '- Some pending work',
      '## [1.0.0] - 2025-01-01',
      '- Initial release',
    ].join('\n');
    const releases = parseChangelog(text);
    expect(releases).toHaveLength(1);
    expect(releases[0]?.version).toBe('1.0.0');
  });

  it('handles empty and headingless input', () => {
    expect(parseChangelog('')).toEqual([]);
    expect(parseChangelog('just some prose, no headings')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// diffChangelog
// ---------------------------------------------------------------------------

describe('diffChangelog', () => {
  const releases = parseChangelog(loadFixtureChangelog());

  it('selects only releases in (from, to]', () => {
    const diff = diffChangelog(releases, '1.4.2', '1.5.0');
    expect(diff.releases.map((r) => r.version)).toEqual(['1.5.0']);
  });

  it('includes the "to" version and excludes the "from" version', () => {
    const diff = diffChangelog(releases, '1.4.0', '2.0.0');
    expect(diff.releases.map((r) => r.version)).toEqual(['2.0.0', '1.5.0', '1.4.2', '1.4.1']);
  });

  it('counts entries per kind', () => {
    const diff = diffChangelog(releases, '1.4.0', '2.0.0');
    expect(diff.counts.breaking).toBe(2);
    expect(diff.counts.security).toBe(1);
    expect(diff.counts.feat).toBeGreaterThanOrEqual(2);
    expect(diff.counts.fix).toBeGreaterThanOrEqual(3);
  });

  it('collects breaking and security entry texts', () => {
    const diff = diffChangelog(releases, '1.4.0', '2.0.0');
    expect(diff.breaking).toHaveLength(2);
    expect(diff.security).toHaveLength(1);
    expect(diff.security[0]).toContain('CVE-2026-12345');
  });

  it('produces a stable summary line', () => {
    const diff = diffChangelog(releases, '1.4.2', '1.5.0');
    expect(diff.releases.map((r) => r.version)).toEqual(['1.5.0']);
    expect(diff.summary).toBe('1 release between 1.4.2 and 1.5.0: 2 feat, 1 fix');
  });

  it('reports an empty diff when no releases fall in range', () => {
    const diff = diffChangelog(releases, '2.0.0', '2.1.0');
    expect(diff.releases).toHaveLength(0);
    expect(diff.summary).toBe('No changelog entries between 2.0.0 and 2.1.0');
    expect(diff.counts).toEqual({ breaking: 0, security: 0, feat: 0, fix: 0, other: 0 });
  });

  it('ignores releases with unparseable versions', () => {
    const bogus: ChangelogRelease[] = [
      { version: 'not-a-version', date: null, entries: [{ kind: 'feat', text: 'x' }] },
      { version: '1.1.0', date: null, entries: [{ kind: 'fix', text: 'y' }] },
    ];
    const diff = diffChangelog(bogus, '1.0.0', '2.0.0');
    expect(diff.releases.map((r) => r.version)).toEqual(['1.1.0']);
  });
});

// ---------------------------------------------------------------------------
// GitHub compare fallback
// ---------------------------------------------------------------------------

describe('parseGitHubCompare', () => {
  it('classifies commit subjects from a compare response', () => {
    const doc = {
      commits: [
        { commit: { message: 'feat: add new endpoint\n\nLong body here' } },
        { commit: { message: 'fix: correct off-by-one' } },
        { commit: { message: 'BREAKING: rename config key' } },
        { commit: { message: 'chore: tidy up' } },
      ],
    };
    const entries = parseGitHubCompare(JSON.stringify(doc));
    expect(entries.map((e) => e.kind)).toEqual(['feat', 'fix', 'breaking', 'other']);
    // Only the subject line is used.
    expect(entries[0]?.text).toBe('feat: add new endpoint');
  });

  it('rejects malformed responses', () => {
    expect(() => parseGitHubCompare('not json')).toThrowError(DataSourceError);
    expect(() => parseGitHubCompare('{"nope": 1}')).toThrowError(DataSourceError);
    expect(() => parseGitHubCompare('{"commits": "nope"}')).toThrowError(DataSourceError);
  });
});

// ---------------------------------------------------------------------------
// Sources + end-to-end changelogDiff
// ---------------------------------------------------------------------------

describe('changelog sources', () => {
  it('OfflineChangelogSource serves fixture text and misses gracefully', async () => {
    const source = new OfflineChangelogSource({
      'npm:widget': loadFixtureChangelog(),
    });
    expect(source.kind).toBe('offline');
    const text = await source.getChangelog('npm', 'Widget');
    expect(text).toContain('2.0.0');
    expect(await source.getChangelog('npm', 'missing')).toBeNull();
  });

  it('HttpChangelogSource fetches through the injected fetcher', async () => {
    const requests: string[] = [];
    const responses = new Map<string, HttpResponse>([
      [
        'https://example.test/widget/CHANGELOG.md',
        { status: 200, body: loadFixtureChangelog() },
      ],
    ]);
    const fetcher = async (req: HttpRequest): Promise<HttpResponse> => {
      requests.push(req.url);
      const res = responses.get(req.url);
      if (!res) throw new Error(`no canned response for ${req.url}`);
      return res;
    };
    const source = new HttpChangelogSource(
      fetcher,
      (_eco, name) => `https://example.test/${name}/CHANGELOG.md`,
    );
    expect(source.kind).toBe('http');
    const diff = await changelogDiff(source, 'npm', 'widget', '1.4.1', '2.0.0');
    expect(requests).toEqual(['https://example.test/widget/CHANGELOG.md']);
    expect(diff).not.toBeNull();
    expect(diff?.counts.breaking).toBe(2);
    expect(diff?.counts.security).toBe(1);
  });

  it('HttpChangelogSource treats 404 as "no changelog"', async () => {
    const source = new HttpChangelogSource(
      async () => ({ status: 404, body: '' }),
      () => 'https://example.test/none/CHANGELOG.md',
    );
    expect(await source.getChangelog('npm', 'none')).toBeNull();
  });

  it('HttpChangelogSource raises on server errors', async () => {
    const source = new HttpChangelogSource(
      async () => ({ status: 500, body: 'boom' }),
      () => 'https://example.test/broken/CHANGELOG.md',
    );
    await expect(source.getChangelog('npm', 'broken')).rejects.toThrowError(DataSourceError);
  });

  it('changelogDiff returns null when no changelog exists', async () => {
    const source = new OfflineChangelogSource({});
    expect(await changelogDiff(source, 'npm', 'widget', '1.0.0', '2.0.0')).toBeNull();
  });
});