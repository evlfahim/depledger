/**
 * On-disk cache for data source responses.
 *
 * The cache is a plain directory of JSON files, one per cache key, with a
 * small envelope recording when the entry was stored. It is deliberately
 * simple and dependency-free so it can be inspected with `cat`.
 *
 * This module performs filesystem I/O and therefore lives outside the pure
 * core kernel boundary rules for `src/core` consumers — but it is still
 * editor-free and DOM-free, so it is safe for CLI, viewer and plugins.
 */

import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Envelope stored on disk for every cache entry. */
interface CacheEnvelope<T> {
  readonly key: string;
  readonly storedAt: string;
  readonly value: T;
}

/** Options for the disk cache. */
export interface DiskCacheOptions {
  /** Directory where cache entries are stored. */
  readonly dir: string;
  /** Maximum age of an entry in milliseconds; default 24 hours. */
  readonly maxAgeMs?: number;
}

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Turn an arbitrary cache key into a filesystem-safe file name. */
export function cacheFileName(key: string): string {
  return `${key.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

/**
 * A JSON-file-backed cache with TTL. Reads return null when missing or
 * stale; writes are atomic (write-temp + rename).
 */
export class DiskCache<T = unknown> {
  private readonly dir: string;
  private readonly maxAgeMs: number;

  constructor(options: DiskCacheOptions) {
    this.dir = options.dir;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  private pathFor(key: string): string {
    return join(this.dir, cacheFileName(key));
  }

  /** Ensure the cache directory exists. */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /** Read a fresh entry, or null when missing/stale/corrupt. */
  async get(key: string, now: number = Date.now()): Promise<T | null> {
    let text: string;
    try {
      text = await readFile(this.pathFor(key), 'utf8');
    } catch {
      return null;
    }
    let envelope: CacheEnvelope<T>;
    try {
      envelope = JSON.parse(text) as CacheEnvelope<T>;
    } catch {
      return null; // corrupt entry: treat as a miss
    }
    if (typeof envelope?.storedAt !== 'string') return null;
    const storedAt = Date.parse(envelope.storedAt);
    if (!Number.isFinite(storedAt) || now - storedAt > this.maxAgeMs) {
      return null;
    }
    return envelope.value;
  }

  /** Store a value under a key, atomically. */
  async set(key: string, value: T, now: number = Date.now()): Promise<void> {
    await this.init();
    const envelope: CacheEnvelope<T> = {
      key,
      storedAt: new Date(now).toISOString(),
      value,
    };
    const finalPath = this.pathFor(key);
    const tmpPath = `${finalPath}.${process.pid}.tmp`;
    await writeFile(tmpPath, JSON.stringify(envelope, null, 2), 'utf8');
    await rename(tmpPath, finalPath);
  }

  /** Delete an entry; resolves even when the entry does not exist. */
  async delete(key: string): Promise<void> {
    try {
      await unlink(this.pathFor(key));
    } catch {
      // already gone
    }
  }

  /** List all keys currently stored (ignores staleness). */
  async keys(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch {
      return [];
    }
    const keys: string[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const text = await readFile(join(this.dir, entry), 'utf8');
        const envelope = JSON.parse(text) as CacheEnvelope<unknown>;
        if (typeof envelope?.key === 'string') keys.push(envelope.key);
      } catch {
        // skip corrupt entries
      }
    }
    return keys.sort();
  }

  /** True when a file exists for this key (regardless of TTL). */
  async has(key: string): Promise<boolean> {
    try {
      const s = await stat(this.pathFor(key));
      return s.isFile();
    } catch {
      return false;
    }
  }
}