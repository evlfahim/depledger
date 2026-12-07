/**
 * Changelog diff engine.
 *
 * Given two versions of a package, this module can:
 *  - parse a Keep-a-Changelog-style markdown CHANGELOG into releases,
 *  - classify each entry as breaking / security / feat / fix / other,
 *  - diff two versions into a `ChangelogDiff` with counts and a summary,
 *  - classify GitHub-compare commit messages as a fallback source,
 *  - fetch or read changelog text through a `ChangelogSource` interface
 *    (offline fixtures or injected HTTP — never the network directly).
 *
 * Pure module: no DOM, no editor APIs, no filesystem access.
 */

import {
  DataSourceError,
  type Ecosystem,
  type HttpFetcher,
  type HttpResponse,
} from './adapters.js';
import { compareSemver } from './semver.js';

// ---------------------------------------------------------------------------
// Entry classification
// ---------------------------------------------------------------------------

/** How a single changelog entry (or commit message) is classified. */
export type EntryKind = 'breaking' | 'security' | 'feat' | 'fix' | 'other';

const BREAKING_RE =
  /\bbreaking\b|breaking change|^!|!\s*:|\bremove\b|\bdrop(s|ped)?\b|\bdeprecat|\breplace[sd]?\b|\brename[sd]?\b/i;
const SECURITY_RE =
  /\bsecurity\b|\bCVE-\d{4}-\d+\b|vulnerab|advisory|\bXSS\b|injection|overflow/i;
const FEAT_RE =
  /^\s*feat\b|^\s*add\b|\badd(s|ed|ing)?\b|\bnew\b|\bintroduc|\bsupport(s|ed)?\b|^\s*feature\b/i;
const FIX_RE =
  /^\s*fix\b|^\s*bug\b|\bfix(es|ed)?\b|\bbug\b|\bcorrect|\bregression\b|^\s*patch\b/i;

/**
 * Classify one changelog entry or commit message.
 *
 * Order matters: breaking wins over security (a breaking security fix is
 * still breaking), then security, then feat, then fix. Conventional-commit
 * prefixes (`feat:`, `fix(scope):`, `feat!:`) are recognized explicitly.
 */
export function classifyEntry(text: string): EntryKind {
  const trimmed = text.trim();
  // Conventional commit: type(optional scope)[!]: subject
  const conventional = /^(\w+)(\([^)]*\))?!?:/.exec(trimmed);
  if (conventional) {
    const bang = trimmed.includes('!');
    const type = (conventional[1] ?? '').toLowerCase();
    if (bang || type === 'breaking') return 'breaking';
    if (type === 'security') return 'security';
    if (type === 'feat' || type === 'feature') return 'feat';
    if (type === 'fix' || type === 'bugfix') return 'fix';
  }
  if (BREAKING_RE.test(trimmed)) return 'breaking';
  if (SECURITY_RE.test(trimmed)) return 'security';
  if (FEAT_RE.test(trimmed)) return 'feat';
  if (FIX_RE.test(trimmed)) return 'fix';
  return 'other';
}

// ---------------------------------------------------------------------------
// Changelog parsing
// ---------------------------------------------------------------------------

/** One classified entry within a release. */
export interface ChangelogEntry {
  readonly kind: EntryKind;
  /** The entry text with markdown noise (bullets, bold markers) stripped. */
  readonly text: string;
}

/** One version section of a CHANGELOG. */
export interface ChangelogRelease {
  readonly version: string;
  /** Release date as written in the heading, when present. */
  readonly date: string | null;
  readonly entries: readonly ChangelogEntry[];
}

const HEADING_RE = /^#{1,6}\s*\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-.]+)?)\]?/;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const BULLET_RE = /^\s*[-*+]\s+/;

function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1') // **bold** -> bold
    .replace(/\*([^*]+)\*/g, '$1') // *italic* -> italic
    .replace(/`([^`]+)`/g, '$1') // `code` -> code
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [link](url) -> link
    .trim();
}

/**
 * Parse a Keep-a-Changelog-style markdown CHANGELOG into releases, in input
 * order. Headings that do not look like versions (e.g. "Unreleased") are
 * skipped. Bullets under a version heading become classified entries.
 */
export function parseChangelog(text: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = [];
  let current: { version: string; date: string | null; entries: ChangelogEntry[] } | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const heading = HEADING_RE.exec(rawLine);
    if (heading) {
      if (current) releases.push(current);
      const version = heading[1] ?? '';
      const dateMatch = DATE_RE.exec(rawLine);
      current = {
        version,
        date: dateMatch ? (dateMatch[1] ?? null) : null,
        entries: [],
      };
      continue;
    }
    if (current && BULLET_RE.test(rawLine)) {
      const body = stripMarkdown(rawLine.replace(BULLET_RE, ''));
      if (body) {
        current.entries.push({ kind: classifyEntry(body), text: body });
      }
    }
  }
  if (current) releases.push(current);
  return releases;
}

// ---------------------------------------------------------------------------
// Diffing two versions
// ---------------------------------------------------------------------------

/** Counts per entry kind. */
export type EntryCounts = Record<EntryKind, number>;

/** The result of diffing a changelog between two versions. */
export interface ChangelogDiff {
  readonly from: string;
  readonly to: string;
  /** Releases in (from, to], newest first. */
  readonly releases: readonly ChangelogRelease[];
  readonly counts: EntryCounts;
  /** Text of every breaking entry, in release order. */
  readonly breaking: readonly string[];
  /** Text of every security entry, in release order. */
  readonly security: readonly string[];
  /** One-line human summary of the diff. */
  readonly summary: string;
}

function emptyCounts(): EntryCounts {
  return { breaking: 0, security: 0, feat: 0, fix: 0, other: 0 };
}

/**
 * Select the releases in the open-closed interval (from, to] and build a
 * diff with counts, breaking/security lists and a summary. Releases whose
 * version cannot be parsed as semver are ignored.
 */
export function diffChangelog(
  releases: readonly ChangelogRelease[],
  from: string,
  to: string,
): ChangelogDiff {
  const selected: ChangelogRelease[] = [];
  for (const release of releases) {
    let cmpFrom: number;
    let cmpTo: number;
    try {
      cmpFrom = compareSemver(from, release.version);
      cmpTo = compareSemver(release.version, to);
    } catch {
      continue; // not a semver version we can compare
    }
    if (cmpFrom < 0 && cmpTo <= 0) selected.push(release);
  }
  // Newest first.
  selected.sort((a, b) => compareSemver(b.version, a.version));

  const counts = emptyCounts();
  const breaking: string[] = [];
  const security: string[] = [];
  for (const release of selected) {
    for (const entry of release.entries) {
      counts[entry.kind] += 1;
      if (entry.kind === 'breaking') breaking.push(entry.text);
      if (entry.kind === 'security') security.push(entry.text);
    }
  }

  const parts: string[] = [];
  if (counts.breaking > 0) parts.push(`${counts.breaking} breaking`);
  if (counts.security > 0) parts.push(`${counts.security} security`);
  if (counts.feat > 0) parts.push(`${counts.feat} feat`);
  if (counts.fix > 0) parts.push(`${counts.fix} fix`);
  if (counts.other > 0) parts.push(`${counts.other} other`);
  const summary =
    selected.length === 0
      ? `No changelog entries between ${from} and ${to}`
      : `${selected.length} release${selected.length === 1 ? '' : 's'} between ${from} and ${to}: ${parts.join(', ')}`;

  return { from, to, releases: selected, counts, breaking, security, summary };
}

// ---------------------------------------------------------------------------
// GitHub compare fallback
// ---------------------------------------------------------------------------

/**
 * Parse the `commits` array of a GitHub compare API response (or any JSON
 * document shaped like it) into classified entries from commit subjects.
 */
export function parseGitHubCompare(text: string): ChangelogEntry[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (cause) {
    throw new DataSourceError(`Invalid JSON from GitHub compare: ${String(cause)}`);
  }
  if (typeof doc !== 'object' || doc === null || !('commits' in doc)) {
    throw new DataSourceError('GitHub compare response has no "commits" array');
  }
  const commits = (doc as Record<string, unknown>)['commits'];
  if (!Array.isArray(commits)) {
    throw new DataSourceError('GitHub compare "commits" is not an array');
  }
  const entries: ChangelogEntry[] = [];
  for (const commit of commits) {
    if (typeof commit !== 'object' || commit === null) continue;
    const inner = (commit as Record<string, unknown>)['commit'];
    const message =
      typeof inner === 'object' && inner !== null
        ? (inner as Record<string, unknown>)['message']
        : undefined;
    const messageText = typeof message === 'string' ? message : '';
    const subject = (messageText.split('\n', 1)[0] ?? '').trim();
    if (!subject) continue;

    entries.push({ kind: classifyEntry(subject), text: subject });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Changelog sources
// ---------------------------------------------------------------------------

/**
 * Where changelog text comes from. Implementations may read from disk,
 * serve offline fixtures, or fetch over HTTP through an injected fetcher.
 */
export interface ChangelogSource {
  readonly kind: 'offline' | 'http';
  /** Raw CHANGELOG markdown for a package, or null when unavailable. */
  getChangelog(ecosystem: Ecosystem, name: string): Promise<string | null>;
}

/** A `ChangelogSource` backed by in-memory fixture text. Zero network. */
export class OfflineChangelogSource implements ChangelogSource {
  readonly kind = 'offline' as const;
  private readonly changelogs: Map<string, string>;

  constructor(fixture: Record<string, string>) {
    this.changelogs = new Map();
    for (const [key, text] of Object.entries(fixture)) {
      this.changelogs.set(key.toLowerCase(), text);
    }
  }

  private static key(ecosystem: Ecosystem, name: string): string {
    return `${ecosystem}:${name.toLowerCase()}`;
  }

  async getChangelog(ecosystem: Ecosystem, name: string): Promise<string | null> {
    return this.changelogs.get(OfflineChangelogSource.key(ecosystem, name)) ?? null;
  }
}

/**
 * A `ChangelogSource` that fetches raw changelog text over HTTP through an
 * injected fetcher. `urlFor` maps (ecosystem, name) to a raw URL, e.g. a
 * raw.githubusercontent.com CHANGELOG path.
 */
export class HttpChangelogSource implements ChangelogSource {
  readonly kind = 'http' as const;
  private readonly fetcher: HttpFetcher;
  private readonly urlFor: (ecosystem: Ecosystem, name: string) => string;

  constructor(fetcher: HttpFetcher, urlFor: (ecosystem: Ecosystem, name: string) => string) {
    this.fetcher = fetcher;
    this.urlFor = urlFor;
  }

  async getChangelog(ecosystem: Ecosystem, name: string): Promise<string | null> {
    const res: HttpResponse = await this.fetcher({
      url: this.urlFor(ecosystem, name),
      method: 'GET',
      headers: { accept: 'text/plain' },
      body: null,
    });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new DataSourceError(`Changelog fetch returned HTTP ${res.status} for ${name}`);
    }
    return res.body;
  }
}

/**
 * End-to-end helper: fetch the changelog for a package, parse it, and diff
 * it between two versions. Returns null when no changelog is available.
 */
export async function changelogDiff(
  source: ChangelogSource,
  ecosystem: Ecosystem,
  name: string,
  from: string,
  to: string,
): Promise<ChangelogDiff | null> {
  const text = await source.getChangelog(ecosystem, name);
  if (text === null) return null;
  return diffChangelog(parseChangelog(text), from, to);
}