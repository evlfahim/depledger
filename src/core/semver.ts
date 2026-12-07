/**
 * Minimal semver helpers used across DepLedger.
 *
 * This module lives in `src/core` and must stay pure: no DOM, no editor
 * APIs, no filesystem access. Later steps (risk scoring, changelog diff,
 * bump planning) build on these primitives.
 */

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Pre-release identifier(s), e.g. ["rc", "1"] for 1.2.3-rc.1 */
  readonly prerelease: readonly string[];
}

const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-.]+))?(?:\+[0-9A-Za-z-.]+)?$/;

/** Parse a semver string like "1.2.3", "v2.0.0-rc.1" into its parts. */
export function parseSemver(input: string): Semver {
  const match = SEMVER_RE.exec(input.trim());
  if (!match) {
    throw new Error(`Invalid semver string: ${JSON.stringify(input)}`);
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

/** Format a Semver back into a canonical "x.y.z[-pre]" string. */
export function formatSemver(v: Semver): string {
  const base = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length > 0 ? `${base}-${v.prerelease.join('.')}` : base;
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  // A version without prerelease outranks one with it.
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x) ? Number(x) : null;
    const yn = /^\d+$/.test(y) ? Number(y) : null;
    if (xn !== null && yn !== null) {
      if (xn !== yn) return xn < yn ? -1 : 1;
    } else if (xn !== null) {
      return -1; // numeric identifiers always have lower precedence
    } else if (yn !== null) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Compare two semver strings.
 * Returns -1, 0 or 1 (a < b, a === b, a > b).
 */
export function compareSemver(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;
  return comparePrerelease(va.prerelease, vb.prerelease);
}

/** The kind of bump between two versions, per semver conventions. */
export type BumpKind = 'patch' | 'minor' | 'major' | 'prerelease' | 'none';

/** Classify the distance between two versions. */
export function bumpKind(from: string, to: string): BumpKind {
  const va = parseSemver(from);
  const vb = parseSemver(to);
  if (va.major !== vb.major) return 'major';
  if (va.minor !== vb.minor) return 'minor';
  if (va.patch !== vb.patch) return 'patch';
  if (va.prerelease.length !== vb.prerelease.length) return 'prerelease';
  if (comparePrerelease(va.prerelease, vb.prerelease) !== 0) return 'prerelease';
  return 'none';
}