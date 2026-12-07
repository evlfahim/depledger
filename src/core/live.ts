/**
 * Live data sources: an npm registry adapter and an OSV.dev advisory
 * adapter, both speaking HTTP through an injected `HttpFetcher` so tests
 * (and offline mode) never touch the network.
 *
 * Pure module: no filesystem access, no global fetch usage of its own —
 * the caller supplies the fetcher.
 */

import {
  DataSourceError,
  mergePublishTimes,
  npmPackumentRequest,
  npmTimeRequest,
  osvQueryRequest,
  parseNpmPackument,
  parseOsvResponse,
  type Advisory,
  type DataSource,
  type Ecosystem,
  type HttpFetcher,
  type PackageInfo,
} from './adapters.js';

/**
 * npm registry adapter. Fetches the packument and (best-effort) the
 * abbreviated time document for publish timestamps.
 */
export class NpmRegistrySource implements DataSource {
  readonly kind = 'registry' as const;
  private readonly fetcher: HttpFetcher;

  constructor(fetcher: HttpFetcher) {
    this.fetcher = fetcher;
  }

  async getPackage(ecosystem: Ecosystem, name: string): Promise<PackageInfo | null> {
    if (ecosystem !== 'npm') {
      throw new DataSourceError(`NpmRegistrySource cannot query ecosystem "${ecosystem}"`);
    }
    const res = await this.fetcher(npmPackumentRequest(name));
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new DataSourceError(`npm registry returned HTTP ${res.status} for ${name}`);
    }
    const info = parseNpmPackument(name, res.body);
    // Best-effort publish timestamps; ignore failures (packument still works).
    try {
      const timeRes = await this.fetcher(npmTimeRequest(name));
      if (timeRes.status >= 200 && timeRes.status < 300) {
        const timeDoc: unknown = JSON.parse(timeRes.body);
        const timesRaw =
          typeof timeDoc === 'object' && timeDoc !== null && 'time' in timeDoc
            ? (timeDoc as Record<string, unknown>)['time']
            : timeDoc;
        if (typeof timesRaw === 'object' && timesRaw !== null) {
          const times: Record<string, string> = {};
          for (const [key, value] of Object.entries(timesRaw)) {
            if (typeof value === 'string') times[key] = value;
          }
          return mergePublishTimes(info, times);
        }
      }
    } catch {
      // keep the packument-only info
    }
    return info;
  }

  async getAdvisories(_ecosystem: Ecosystem, _name: string, _version: string): Promise<Advisory[]> {
    // The registry is not an advisory source; use the OSV adapter for that.
    return [];
  }
}

/** OSV.dev advisory adapter. */
export class OsvSource implements DataSource {
  readonly kind = 'osv' as const;
  private readonly fetcher: HttpFetcher;

  constructor(fetcher: HttpFetcher) {
    this.fetcher = fetcher;
  }

  async getPackage(_ecosystem: Ecosystem, _name: string): Promise<PackageInfo | null> {
    // OSV is not a registry; use the npm adapter for metadata.
    return null;
  }

  async getAdvisories(ecosystem: Ecosystem, name: string, version: string): Promise<Advisory[]> {
    const res = await this.fetcher(osvQueryRequest(ecosystem, name, version));
    if (res.status === 404) return [];
    if (res.status < 200 || res.status >= 300) {
      throw new DataSourceError(`OSV returned HTTP ${res.status} for ${name}@${version}`);
    }
    return parseOsvResponse(ecosystem, res.body);
  }
}