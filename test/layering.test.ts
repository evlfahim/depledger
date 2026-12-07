/**
 * Layering enforcement test.
 *
 * `src/core` must stay a pure, host-agnostic library: no `vscode` API, no
 * browser/DOM modules, no npm packages, no imports from the CLI/web/extension
 * shells. This test runs dependency-cruiser's `cruise()` programmatically over
 * `src/core` with the project's `.dependency-cruiser.cjs` rules and asserts:
 *
 *  1. zero violations of the `core-no-dom-modules` rule (and of every other
 *     core rule, for good measure),
 *  2. no module in `src/core` resolves to a `vscode` import,
 *  3. no module in `src/core` resolves to a DOM/browser module or an npm
 *     package — every dependency is either a local module inside `src/core`
 *     or a node: builtin.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cruise } from 'dependency-cruiser';
import extractDepcruiseOptions from 'dependency-cruiser/config-utl/extract-depcruise-options';

const REPO_ROOT = join(import.meta.dirname, '..');
const CORE_DIR = join(REPO_ROOT, 'src', 'core');
const RULES_FILE = join(REPO_ROOT, '.dependency-cruiser.cjs');

/**
 * Modules that are allowed as dependencies of src/core:
 * - local modules inside src/core (resolved paths start with 'src/core/')
 * - node: builtins (depcruise strips the 'node:' protocol, so they appear as
 *   bare names like 'fs' or 'fs/promises')
 */
const ALLOWED_LOCAL_PREFIX = 'src/core/';
const NODE_BUILTIN_PREFIXES = [
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'constants',
  'crypto',
  'diagnostics_channel',
  'dns',
  'dgram',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'sea',
  'sqlite',
  'stream',
  'string_decoder',
  'timers',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
];

/**
 * DOM / browser globals and modules that must never appear in src/core.
 * Checked against both the resolved path and the raw module specifier.
 */
const DOM_IMPORT_PATTERNS: RegExp[] = [
  /^window$/,
  /^document$/,
  /^navigator$/,
  /^localStorage$/,
  /^sessionStorage$/,
  /^canvas$/,
  /^jsdom$/,
  /^happy-dom$/,
  /^domino$/,
  /^jquery$/,
  /^react$/,
  /^react-dom$/,
  /^vue$/,
  /^@vscode/,
  /^vscode/,
];

interface ICruisedDependency {
  resolved?: string;
  module: string;
  protocol?: string;
  dependencyTypes?: string[];
}

interface ICruisedModule {
  source: string;
  dependencies: ICruisedDependency[];
}

interface ICruiseOutput {
  modules: ICruisedModule[];
  summary: {
    violations: Array<{
      from: string;
      to: string;
      rule: { name: string; severity?: string };
    }>;
    totalCruised: number;
    totalDependenciesCruised?: number;
  };
}

async function cruiseCore(): Promise<ICruiseOutput> {
  expect(existsSync(RULES_FILE), '.dependency-cruiser.cjs must exist').toBe(
    true,
  );
  // Load the project's rules through dependency-cruiser's own config
  // extractor, which flattens the rule set and sets `validate: true` — the
  // documented way to make the programmatic cruise() apply the rules.
  // (Passing only `rulesFile` does NOT validate; `validate: true` without a
  // flattened `ruleSet` crashes the validator.)
  const options = await extractDepcruiseOptions(RULES_FILE);
  expect(options.validate, 'rules file should enable validation').toBe(true);
  const reporterOutput = await cruise(
    [CORE_DIR],
    // cache: false explicitly — we never want a stale cache to mask a
    // freshly introduced layering violation.
    { ...options, cache: false },
    undefined,
    undefined,
  );
  expect(
    typeof reporterOutput.output === 'object',
    'cruise() should return a structured result object',
  ).toBe(true);
  return reporterOutput.output as unknown as ICruiseOutput;
}

function isAllowedDependency(dep: ICruisedDependency): boolean {
  const resolved = dep.resolved ?? dep.module;
  if (resolved.startsWith(ALLOWED_LOCAL_PREFIX)) {
    return true;
  }
  if (dep.protocol === 'node:') {
    return true;
  }
  return NODE_BUILTIN_PREFIXES.some(
    (builtin) => resolved === builtin || resolved.startsWith(`${builtin}/`),
  );
}

describe('src/core layering', () => {
  it('cruises a non-trivial number of modules', async () => {
    const result = await cruiseCore();
    expect(result.summary.totalCruised).toBeGreaterThan(5);
    expect(result.modules.length).toBeGreaterThan(5);
  });

  it('has zero violations of the core-no-dom-modules rule', async () => {
    const result = await cruiseCore();
    const domViolations = result.summary.violations.filter(
      (v) => v.rule.name === 'core-no-dom-modules',
    );
    expect(domViolations).toEqual([]);
  });

  it('has zero violations of any core rule', async () => {
    const result = await cruiseCore();
    expect(result.summary.violations).toEqual([]);
  });

  it('never resolves to a vscode import', async () => {
    const result = await cruiseCore();
    const vscodeImports: string[] = [];
    for (const mod of result.modules) {
      for (const dep of mod.dependencies) {
        const resolved = dep.resolved ?? dep.module;
        const raw = dep.module;
        if (
          resolved === 'vscode' ||
          raw === 'vscode' ||
          /^vscode($|\/)/.test(raw) ||
          /^@vscode\//.test(raw)
        ) {
          vscodeImports.push(`${mod.source} -> ${raw}`);
        }
      }
    }
    expect(vscodeImports).toEqual([]);
  });

  it('never resolves to a DOM/browser module', async () => {
    const result = await cruiseCore();
    const domImports: string[] = [];
    for (const mod of result.modules) {
      for (const dep of mod.dependencies) {
        const resolved = dep.resolved ?? dep.module;
        const raw = dep.module;
        for (const pattern of DOM_IMPORT_PATTERNS) {
          if (pattern.test(resolved) || pattern.test(raw)) {
            domImports.push(`${mod.source} -> ${raw}`);
          }
        }
      }
    }
    expect(domImports).toEqual([]);
  });

  it('only depends on local src/core modules or node: builtins', async () => {
    const result = await cruiseCore();
    const offenders: string[] = [];
    for (const mod of result.modules) {
      for (const dep of mod.dependencies) {
        if (!isAllowedDependency(dep)) {
          offenders.push(
            `${mod.source} -> ${dep.module} (resolved: ${dep.resolved ?? 'unresolved'}, types: ${JSON.stringify(dep.dependencyTypes ?? [])})`,
          );
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('has no DOM globals referenced in core source files', () => {
    // Belt-and-braces: even a bare `window.foo` reference without an import
    // would be a layering smell. Scan the raw sources for DOM global usage.
    const domGlobalPattern =
      /(?<![.\w])(window|document|localStorage|sessionStorage|navigator)\s*[.[]/;
    const offenders: string[] = [];
    const coreFiles = listCoreSources();
    expect(coreFiles.length).toBeGreaterThan(5);
    for (const file of coreFiles) {
      const content = readFileSync(file, 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, i) => {
        if (domGlobalPattern.test(line)) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

function listCoreSources(): string[] {
  return readdirSync(CORE_DIR)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => join(CORE_DIR, f));
}