/**
 * Public entry point for the pure core library.
 *
 * `src/core` is the shared kernel used by the CLI (`src/cli`), the web
 * viewer (`src/web`) and future plugin hosts (VS Code, CI bots). It must
 * never import editor or browser APIs — enforced later by dependency-cruiser.
 */

export * from './semver.js';
export * from './ledger.js';
export * from './toml.js';
export * from './scanners.js';
export * from './adapters.js';
export * from './changelog.js';
export * from './risk.js';
export * from './reasons.js';
export * from './report.js';
export * from './planner.js';
export * from './apply.js';
export * from './audit.js';
export * from './live.js';
export * from './cache.js';
export * from './caching.js';