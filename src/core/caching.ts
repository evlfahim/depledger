/**
 * A caching decorator around any `DataSource`: reads go through the
 * on-disk cache first, misses are fetched from the wrapped source and
 * stored. In offline mode the cache is still consulted, but the wrapped
 * source is expected to be an OfflineDataSource (no network).
 */

import type { DiskCache } from './cache.js';
import type {
  Advisory,
  DataSource,
  Ecosystem,
  PackageInfo,
} from './adapters.js';

/** Cache key helpers, exported so tests and tooling can predict keys. */
export function packageCacheKey(ecosystem: Ecosystem, name: string): string {
  return `pkg:${ecosystem}:${name.toLowerCase()}`;
}

export function advisoryCacheKey(ecosystem: Ecosystem, name: string, version: string): string {
  return `adv:${ecosystem}:${name.toLowerCase()}@${version}`;
}

/**
 * Wrap a DataSource with an on-disk cache. `null` results are cached too
 * (as a sentinel) so repeated misses do not hammer the network.
 */
export class CachingDataSource implements DataSource {
  readonly kind: DataSource['kind'];
  private readonly inner: DataSource;
  private readonly cache: DiskCache<PackageInfo | null | Advisory[]>;

  constructor(inner: DataSource, cache: DiskCache<PackageInfo | null | Advisory[]>) {
    this.inner = inner;
    this.cache = cache;
    this.kind = inner.kind;
  }

  async getPackage(ecosystem: Ecosystem, name: string): Promise<PackageInfo | null> {
    const key = packageCacheKey(ecosystem, name);
    const cached = await this.cache.get(key);
    if (cached !== null) return cached as PackageInfo;
    if (await this.cache.has(key)) {
      // Cached null (a known-miss sentinel).
      return null;
    }
    const info = await this.inner.getPackage(ecosystem, name);
    await this.cache.set(key, info);
    return info;
  }

  async getAdvisories(ecosystem: Ecosystem, name: string, version: string): Promise<Advisory[]> {
    const key = advisoryCacheKey(ecosystem, name, version);
    const cached = await this.cache.get(key);
    if (cached !== null) return cached as Advisory[];
    const advisories = await this.inner.getAdvisories(ecosystem, name, version);
    await this.cache.set(key, advisories);
    return advisories;
  }
}