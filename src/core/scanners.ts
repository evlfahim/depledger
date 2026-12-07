/**
 * Manifest scanners: turn package.json / package-lock.json /
 * requirements.txt / poetry.lock text into normalized pins.
 *
 * Scanners are pure: they take strings and return pins. File reading is
 * the caller's job (see src/cli), which keeps `src/core` free of
 * filesystem, DOM and editor imports.
 */

import { parseToml, type TomlTable } from './toml.js';

/** Which manifest a pin came from. */
export type Ecosystem = 'npm' | 'pypi';

/** How a pin was resolved: declared range vs. locked/resolved version. */
export type PinSource = 'declared' | 'locked' | 'resolved';

/** A normalized dependency pin, ready to feed into the ledger. */
export interface Pin {
  readonly ecosystem: Ecosystem;
  /** Package name, lowercased for npm, PEP 503-normalized for pypi. */
  readonly name: string;
  /** The exact resolved version, or null when only a range is known. */
  readonly version: string | null;
  /** The declared range/specification, e.g. "^4.17.0" or ">=1.2,<2". */
  readonly range: string | null;
  readonly source: PinSource;
  /** 'dependencies' | 'devDependencies' | 'optional' | 'runtime' | ... */
  readonly dev: boolean;
  /** Where the pin was found, e.g. "package.json" or "requirements.txt". */
  readonly file: string;
}

export class ScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScanError';
  }
}

/** PEP 503 name normalization: lowercase, runs of -_. collapse to "-". */
export function normalizePypiName(name: string): string {
  return name.trim().replace(/[-_.]+/g, '-').toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string, label: string): Record<string, unknown> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (cause) {
    throw new ScanError(`Invalid JSON in ${label}: ${String(cause)}`);
  }
  if (!isRecord(data)) {
    throw new ScanError(`Expected a JSON object in ${label}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// npm: package.json
// ---------------------------------------------------------------------------

const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/**
 * Scan a package.json document into declared pins.
 * Ranges are kept verbatim; resolved versions come from the lockfile.
 */
export function scanPackageJson(text: string, file = 'package.json'): Pin[] {
  const data = parseJson(text, file);
  const pins: Pin[] = [];
  for (const field of DEP_FIELDS) {
    const section = data[field];
    if (!isRecord(section)) continue;
    const dev = field === 'devDependencies';
    for (const [rawName, rawRange] of Object.entries(section)) {
      if (typeof rawRange !== 'string') {
        throw new ScanError(
          `Expected string range for "${rawName}" in ${field} of ${file}`,
        );
      }
      pins.push({
        ecosystem: 'npm',
        name: rawName.toLowerCase(),
        version: null,
        range: rawRange,
        source: 'declared',
        dev,
        file,
      });
    }
  }
  return pins;
}

// ---------------------------------------------------------------------------
// npm: package-lock.json (lockfileVersion 2 and 3)
// ---------------------------------------------------------------------------

/**
 * Scan a package-lock.json document into resolved pins.
 *
 * Emits one pin per entry in `packages` (preferred, lockfileVersion >= 1),
 * skipping the root package entry. Falls back to the v1 `dependencies`
 * tree when `packages` is absent.
 */
export function scanPackageLock(text: string, file = 'package-lock.json'): Pin[] {
  const data = parseJson(text, file);
  const packages = data['packages'];
  if (isRecord(packages)) {
    return scanLockPackages(packages, file);
  }
  const deps = data['dependencies'];
  if (isRecord(deps)) {
    return scanLockDependencies(deps, file);
  }
  throw new ScanError(
    `package-lock.json has neither "packages" nor "dependencies" in ${file}`,
  );
}

function scanLockPackages(packages: Record<string, unknown>, file: string): Pin[] {
  const pins: Pin[] = [];
  for (const [path, rawEntry] of Object.entries(packages)) {
    // The root package entry is an empty string; it is not a dependency.
    if (path === '') continue;
    if (!isRecord(rawEntry)) {
      throw new ScanError(`Malformed package entry "${path}" in ${file}`);
    }
    if (rawEntry['link'] === true || rawEntry['resolved'] === undefined) {
      // Workspace links and unresolved entries carry no version pin.
      continue;
    }
    const version = rawEntry['version'];
    if (typeof version !== 'string') {
      throw new ScanError(`Missing "version" for "${path}" in ${file}`);
    }
    const name = path.startsWith('node_modules/')
      ? path.slice('node_modules/'.length)
      : path;
    pins.push({
      ecosystem: 'npm',
      name: name.toLowerCase(),
      version,
      range: null,
      source: 'locked',
      dev: rawEntry['dev'] === true,
      file,
    });
  }
  return pins;
}

function scanLockDependencies(
  deps: Record<string, unknown>,
  file: string,
): Pin[] {
  const pins: Pin[] = [];
  const walk = (section: Record<string, unknown>, dev: boolean): void => {
    for (const [name, rawEntry] of Object.entries(section)) {
      if (!isRecord(rawEntry)) {
        throw new ScanError(`Malformed dependency entry "${name}" in ${file}`);
      }
      const version = rawEntry['version'];
      if (typeof version === 'string') {
        pins.push({
          ecosystem: 'npm',
          name: name.toLowerCase(),
          version,
          range: null,
          source: 'locked',
          dev: dev || rawEntry['dev'] === true,
          file,
        });
      }
      const requires = rawEntry['requires'];
      if (isRecord(requires)) {
        // v1 lockfiles nest transitive deps under "requires" -> "dependencies".
        const nested = requires['dependencies'];
        if (isRecord(nested)) walk(nested, dev);
      }
    }
  };
  walk(deps, false);
  return pins;
}

// ---------------------------------------------------------------------------
// pypi: requirements.txt
// ---------------------------------------------------------------------------

/**
 * Scan a requirements.txt document into pins.
 *
 * Supports `name==version` exact pins and `name==version ; markers` lines.
 * Comments, blank lines, `-r`/`-c` includes, options (`-i`, `--index-url`)
 * and editable installs are skipped. Non-`==` specifiers (>=, ~=, etc.)
 * are kept as declared ranges with a null version.
 */
export function scanRequirementsTxt(
  text: string,
  file = 'requirements.txt',
): Pin[] {
  const pins: Pin[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (line === '') continue;
    if (line.startsWith('-')) continue; // options, -r/-c includes, -e edits
    const parsed = parseRequirement(line);
    if (parsed) {
      pins.push({
        ecosystem: 'pypi',
        ...parsed,
        file,
      });
    }
  }
  return pins;
}

function stripComment(line: string): string {
  // '#' starts a comment unless inside quotes (rare in requirements files).
  const hash = line.indexOf('#');
  return hash === -1 ? line : line.slice(0, hash);
}

interface ParsedRequirement {
  readonly name: string;
  readonly version: string | null;
  readonly range: string | null;
  readonly source: PinSource;
  readonly dev: boolean;
}

const REQUIREMENT_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(.*)$/;

function parseRequirement(line: string): ParsedRequirement | null {
  // Drop environment markers and extras for name/version purposes.
  const withoutMarkers = line.split(';')[0]?.trim() ?? '';
  const match = REQUIREMENT_RE.exec(withoutMarkers);
  if (!match) return null;
  const name = normalizePypiName(match[1] ?? '');
  const rest = (match[2] ?? '').trim();
  if (rest === '') {
    return { name, version: null, range: null, source: 'declared', dev: false };
  }
  // Strip extras: pkg[extra1,extra2]==1.0
  const withoutExtras = rest.replace(/^\[[^\]]*\]/, '');
  const eq = /^==\s*([^\s,]+)$/.exec(withoutExtras);
  if (eq) {
    return {
      name,
      version: eq[1] ?? null,
      range: `==${eq[1] ?? ''}`,
      source: 'resolved',
      dev: false,
    };
  }
  return {
    name,
    version: null,
    range: withoutExtras || null,
    source: 'declared',
    dev: false,
  };
}

// ---------------------------------------------------------------------------
// pypi: poetry.lock
// ---------------------------------------------------------------------------

/**
 * Scan a poetry.lock document into resolved pins.
 *
 * Each `[[package]]` table yields one pin with its resolved version,
 * category (dev when main/extras are empty) and optional extras.
 */
export function scanPoetryLock(text: string, file = 'poetry.lock'): Pin[] {
  const doc = parseToml(text);
  const packages = doc['package'];
  if (!Array.isArray(packages)) {
    throw new ScanError(`poetry.lock has no [[package]] entries in ${file}`);
  }
  const pins: Pin[] = [];
  for (const entry of packages) {
    if (!isRecord(entry)) {
      throw new ScanError(`Malformed [[package]] entry in ${file}`);
    }
    const name = entry['name'];
    const version = entry['version'];
    if (typeof name !== 'string' || typeof version !== 'string') {
      throw new ScanError(`[[package]] entry missing name/version in ${file}`);
    }
    const category = entry['category'];
    // Poetry 1.x writes category as a string ("main"/"dev");
    // Poetry 2.x writes category.main / category.optional arrays.
    let dev: boolean;
    if (typeof category === 'string') {
      dev = category === 'dev';
    } else if (isRecord(category) && Array.isArray(category['main'])) {
      dev = (category['main'] as unknown[]).length === 0;
    } else {
      dev = false;
    }
    pins.push({
      ecosystem: 'pypi',
      name: normalizePypiName(name),
      version,
      range: null,
      source: 'locked',
      dev,
      file,
    });
  }
  return pins;
}

// ---------------------------------------------------------------------------
// Unified entry point
// ---------------------------------------------------------------------------

/** Recognized manifest file names, mapped to their scanner. */
export type ManifestKind =
  | 'package.json'
  | 'package-lock.json'
  | 'requirements.txt'
  | 'poetry.lock';

export function manifestKind(fileName: string): ManifestKind | null {
  const base = fileName.split(/[/\\]/).pop() ?? fileName;
  switch (base) {
    case 'package.json':
    case 'package-lock.json':
    case 'requirements.txt':
    case 'poetry.lock':
      return base;
    default:
      return null;
  }
}

/** Scan any supported manifest by file name. */
export function scanManifest(
  fileName: string,
  text: string,
): Pin[] {
  const kind = manifestKind(fileName);
  if (!kind) {
    throw new ScanError(`Unsupported manifest file: ${fileName}`);
  }
  switch (kind) {
    case 'package.json':
      return scanPackageJson(text, fileName);
    case 'package-lock.json':
      return scanPackageLock(text, fileName);
    case 'requirements.txt':
      return scanRequirementsTxt(text, fileName);
    case 'poetry.lock':
      return scanPoetryLock(text, fileName);
  }
}

/**
 * Merge declared pins (package.json / requirements.txt) with locked pins
 * (lockfiles): locked versions win, declared ranges are attached to the
 * matching locked pin by name.
 */
export function mergePins(declared: readonly Pin[], locked: readonly Pin[]): Pin[] {
  const byName = new Map<string, Pin>();
  for (const pin of declared) {
    byName.set(pin.name, pin);
  }
  const merged: Pin[] = [];
  for (const pin of locked) {
    const declaredPin = byName.get(pin.name);
    if (declaredPin) {
      byName.delete(pin.name);
      merged.push({ ...pin, range: declaredPin.range ?? pin.range });
    } else {
      merged.push(pin);
    }
  }
  // Declared pins with no lock entry remain (e.g. unpinned ranges).
  for (const pin of byName.values()) merged.push(pin);
  return merged;
}

// Re-export for convenience in tests/callers.
export { parseToml };
export type { TomlTable };