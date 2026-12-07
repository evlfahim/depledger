/**
 * Data source adapters: registry metadata (npm) and security advisories
 * (OSV.dev), behind a single `DataSource` interface.
 *
 * This module is pure: it defines the interface, the HTTP request/response
 * shapes, and pure parsing/normalization helpers. Network access lives in
 * `src/core/net.ts` (fetch-based, injectable) and the on-disk cache in
 * `src/core/cache.ts`. Offline fixture mode is just a `DataSource`
 * implementation backed by committed JSON fixtures — no network, no keys.
 */

import type { Ecosystem } from './scanners.js';
export type { Ecosystem };

/** A registry record for one package version. */
export interface VersionInfo {
  readonly version: string;
  /** ISO-8601 publish timestamp, when known. */
  readonly publishedAt: string | null;
  /** Whether this version has been deprecated by its publisher. */
  readonly deprecated: boolean;
  /** URL of the changelog / release notes, when known. */
  readonly changelog: string | null;
}

/** A registry record for one package. */
export interface PackageInfo {
  readonly ecosystem: Ecosystem;
  readonly name: string;
  readonly latest: string | null;
  readonly versions: readonly VersionInfo[];
}

/** Severity band of a vulnerability, normalized across ecosystems. */
export type Severity = 'critical' | 'high' | 'moderate' | 'low' | 'unknown';

/** A single advisory (vulnerability) affecting a package version. */
export interface Advisory {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly severity: Severity;
  /** CVSS score 0..10 when the source provides one. */
  readonly score: number | null;
  /** Ecosystem this advisory belongs to, e.g. "npm" or "PyPI". */
  readonly ecosystem: Ecosystem;
  /** Fixed version, when the advisory names one. */
  readonly fixedIn: string | null;
  /** ISO-8601 publication date of the advisory. */
  readonly published: string | null;
  /** URL with more details. */
  readonly url: string | null;
}

/**
 * The single interface every data source implements: registry lookups and
 * advisory lookups. Implementations may be live (HTTP), cached, or offline
 * fixtures; consumers cannot tell the difference.
 */
export interface DataSource {
  readonly kind: 'registry' | 'osv' | 'offline';
  /** Registry metadata for a package, or null when unknown. */
  getPackage(ecosystem: Ecosystem, name: string): Promise<PackageInfo | null>;
  /** All advisories affecting a specific version, newest first. */
  getAdvisories(ecosystem: Ecosystem, name: string, version: string): Promise<Advisory[]>;
}

// ---------------------------------------------------------------------------
// HTTP request/response shapes (pure data; no fetch here)
// ---------------------------------------------------------------------------

/** A minimal HTTP request description, resolved by an injected fetcher. */
export interface HttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

/** The result of performing an HTTP request. */
export interface HttpResponse {
  readonly status: number;
  readonly body: string;
}

/** A function that performs HTTP requests (e.g. a wrapped global fetch). */
export type HttpFetcher = (req: HttpRequest) => Promise<HttpResponse>;

/** Raised when a remote source returns something unusable. */
export class DataSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataSourceError';
  }
}

// ---------------------------------------------------------------------------
// npm registry adapter
// ---------------------------------------------------------------------------

/**
 * Builds the request URL for the npm registry packument of a package.
 * Scoped names keep their slash: "@scope/name" -> ".../@scope%2fname".
 */
export function npmRegistryUrl(name: string): string {
  const encoded = name.trim().replace('/', '%2f');
  return `https://registry.npmjs.org/${encoded}`;
}

/** Builds the HTTP request used to fetch a packument. */
export function npmPackumentRequest(name: string): HttpRequest {
  return {
    url: npmRegistryUrl(name),
    method: 'GET',
    headers: { accept: 'application/json' },
    body: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string, label: string): Record<string, unknown> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (cause) {
    throw new DataSourceError(`Invalid JSON from ${label}: ${String(cause)}`);
  }
  if (!isRecord(data)) {
    throw new DataSourceError(`Expected a JSON object from ${label}`);
  }
  return data;
}

/**
 * Parse an npm packument (registry metadata document) into a PackageInfo.
 * Accepts the full packument shape (`versions`, `dist-tags`) and ignores
 * anything it does not need.
 */
export function parseNpmPackument(name: string, text: string): PackageInfo {
  const doc = parseJson(text, `npm registry (${name})`);
  const versionsRaw = doc['versions'];
  if (!isRecord(versionsRaw)) {
    throw new DataSourceError(`npm packument for ${name} has no "versions" map`);
  }
  const versions: VersionInfo[] = [];
  for (const [version, entryRaw] of Object.entries(versionsRaw)) {
    if (!isRecord(entryRaw)) continue;
    const deprecated = entryRaw['deprecated'];
    const links = isRecord(entryRaw['links']) ? entryRaw['links'] : {};
    const changelog = typeof links['changelog'] === 'string' ? links['changelog'] : null;
    versions.push({
      version,
      publishedAt: null, // packuments do not carry per-version timestamps
      deprecated: typeof deprecated === 'string' || deprecated === true,
      changelog,
    });
  }
  const distTags = isRecord(doc['dist-tags']) ? doc['dist-tags'] : {};
  const latest = typeof distTags['latest'] === 'string' ? distTags['latest'] : null;
  return { ecosystem: 'npm', name: name.toLowerCase(), latest, versions };
}

/**
 * Build the HTTP request for the npm registry time document, which carries
 * per-version publish timestamps.
 */
export function npmTimeRequest(name: string): HttpRequest {
  return {
    url: `${npmRegistryUrl(name)}/../${encodeURIComponent(name.replace(/^@/, '').replace('/', '%2f'))}`,
    method: 'GET',
    headers: { accept: 'application/json' },
    body: null,
  };
}

/**
 * Merge per-version publish timestamps (from the abbreviated time document)
 * into a PackageInfo. Unknown versions are left untouched.
 */
export function mergePublishTimes(info: PackageInfo, time: Record<string, string>): PackageInfo {
  const versions = info.versions.map((v) => {
    const publishedAt = time[v.version];
    return publishedAt ? { ...v, publishedAt } : v;
  });
  return { ...info, versions };
}

// ---------------------------------------------------------------------------
// OSV.dev adapter
// ---------------------------------------------------------------------------

/** Builds the HTTP request for an OSV query against one package version. */
export function osvQueryRequest(ecosystem: Ecosystem, name: string, version: string): HttpRequest {
  const os = ecosystem === 'npm' ? 'npm' : ecosystem === 'pypi' ? 'PyPI' : ecosystem;
  return {
    url: 'https://api.osv.dev/v1/query',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ package: { name, ecosystem: os }, version }),
  };
}

/** Map an OSV severity string (e.g. "CRITICAL", "HIGH") to our Severity. */
export function normalizeSeverity(raw: string | undefined): Severity {
  switch ((raw ?? '').toUpperCase()) {
    case 'CRITICAL':
      return 'critical';
    case 'HIGH':
      return 'high';
    case 'MODERATE':
    case 'MEDIUM':
      return 'moderate';
    case 'LOW':
      return 'low';
    default:
      return 'unknown';
  }
}

/** Extract a CVSS score (0..10) from an OSV severity list, if present. */
function extractScore(severities: unknown): number | null {
  if (!Array.isArray(severities)) return null;
  for (const entry of severities) {
    if (!isRecord(entry)) continue;
    const score = typeof entry['score'] === 'string' ? Number(entry['score']) : NaN;
    if (Number.isFinite(score) && score >= 0 && score <= 10) return score;
  }
  return null;
}

function extractFixedIn(affected: unknown): string | null {
  if (!Array.isArray(affected)) return null;
  for (const range of affected) {
    if (!isRecord(range)) continue;
    const events = range['events'];
    if (!Array.isArray(events)) continue;
    for (const event of events) {
      if (isRecord(event) && typeof event['fixed'] === 'string') {
        return event['fixed'];
      }
    }
  }
  return null;
}

/**
 * Parse an OSV query response into normalized advisories, sorted newest
 * first. Tolerates missing fields; throws only on unusable JSON.
 */
export function parseOsvResponse(ecosystem: Ecosystem, text: string): Advisory[] {
  const doc = parseJson(text, 'OSV query response');
  const vulns = Array.isArray(doc['vulns']) ? doc['vulns'] : [];
  const advisories: Advisory[] = [];
  for (const vuln of vulns) {
    if (!isRecord(vuln)) continue;
    const id = typeof vuln['id'] === 'string' ? vuln['id'] : null;
    if (!id) continue;
    const summary =
      typeof vuln['summary'] === 'string'
        ? vuln['summary']
        : typeof vuln['details'] === 'string'
          ? vuln['details'].slice(0, 200)
          : '';
    const aliases = Array.isArray(vuln['aliases'])
      ? vuln['aliases'].filter((a): a is string => typeof a === 'string')
      : [];
    const severityList = Array.isArray(vuln['severity']) ? vuln['severity'] : [];
    const severity =
      severityList
        .map((s) =>
          isRecord(s)
            ? normalizeSeverity(typeof s['type'] === 'string' ? s['type'] : String(s['score'] ?? ''))
            : 'unknown',
        )
        .find((s) => s !== 'unknown') ?? 'unknown';
    advisories.push({
      id,
      aliases,
      summary,
      severity,
      score: extractScore(severityList),
      ecosystem,
      fixedIn: extractFixedIn(vuln['affected']),
      published: typeof vuln['published'] === 'string' ? vuln['published'] : null,
      url: typeof vuln['modified'] === 'string' ? `https://osv.dev/vulnerability/${id}` : `https://osv.dev/vulnerability/${id}`,
    });
  }
  advisories.sort((a, b) => (b.published ?? '').localeCompare(a.published ?? ''));
  return advisories;
}

// ---------------------------------------------------------------------------
// Offline fixture mode
// ---------------------------------------------------------------------------

/** The shape of an offline fixture file (one per ecosystem or shared). */
export interface OfflineFixture {
  readonly packages?: Record<string, PackageInfo>;
  readonly advisories?: Record<string, readonly Advisory[]>;
}

/**
 * A `DataSource` backed entirely by in-memory fixture data. Used by
 * `--offline` mode and by tests: zero network, zero keys, deterministic.
 */
export class OfflineDataSource implements DataSource {
  readonly kind = 'offline' as const;
  private readonly packages: Map<string, PackageInfo>;
  private readonly advisories: Map<string, Advisory[]>;

  constructor(fixture: OfflineFixture) {
    this.packages = new Map();
    for (const [key, info] of Object.entries(fixture.packages ?? {})) {
      this.packages.set(key.toLowerCase(), info);
    }
    this.advisories = new Map();
    for (const [key, list] of Object.entries(fixture.advisories ?? {})) {
      this.advisories.set(key.toLowerCase(), [...list]);
    }
  }

  private static pkgKey(ecosystem: Ecosystem, name: string): string {
    return `${ecosystem}:${name.toLowerCase()}`;
  }

  async getPackage(ecosystem: Ecosystem, name: string): Promise<PackageInfo | null> {
    return this.packages.get(OfflineDataSource.pkgKey(ecosystem, name)) ?? null;
  }

  async getAdvisories(ecosystem: Ecosystem, name: string, version: string): Promise<Advisory[]> {
    return this.getAdvisoriesSync(ecosystem, name, version);
  }

  /** Synchronous variant of `getAdvisories` for callers that already hold the fixture. */
  getAdvisoriesSync(ecosystem: Ecosystem, name: string, version: string): Advisory[] {
    const key = `${OfflineDataSource.pkgKey(ecosystem, name)}@${version}`;
    const list = this.advisories.get(key);
    return list ? [...list] : [];
  }

  /** Synchronous variant of `getPackage` for callers that already hold the fixture. */
  getPackageSync(ecosystem: Ecosystem, name: string): PackageInfo | null {
    return this.packages.get(OfflineDataSource.pkgKey(ecosystem, name)) ?? null;
  }
}