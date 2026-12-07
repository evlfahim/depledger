import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ScanError,
  mergePins,
  manifestKind,
  normalizePypiName,
  scanManifest,
  scanPackageJson,
  scanPackageLock,
  scanPoetryLock,
  scanRequirementsTxt,
  type Pin,
} from '../src/core/scanners.js';
import { parseToml } from '../src/core/toml.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

function fixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf8');
}

function byName(pins: readonly Pin[]): Map<string, Pin> {
  return new Map(pins.map((p) => [p.name, p]));
}

describe('scanPackageJson', () => {
  it('emits declared pins for every dependency field', () => {
    const pins = scanPackageJson(fixture('package.json'));
    const map = byName(pins);
    const express = map.get('express');
    expect(express).toMatchObject({
      ecosystem: 'npm',
      name: 'express',
      version: null,
      range: '^4.18.2',
      source: 'declared',
      dev: false,
      file: 'package.json',
    });

    expect(pins).toHaveLength(5);
    expect(map.get('lodash')?.range).toBe('4.17.21');
    expect(map.get('vitest')?.dev).toBe(true);
    expect(map.get('fsevents')?.dev).toBe(false); // optional, not dev
    expect(map.get('react')?.dev).toBe(false); // peer, not dev
  });

  it('lowercases npm names', () => {
    const pins = scanPackageJson(
      JSON.stringify({ dependencies: { 'Left-Pad': '^1.0.0' } }),
    );
    expect(pins[0]?.name).toBe('left-pad');
  });

  it('throws ScanError on invalid JSON', () => {
    expect(() => scanPackageJson('{not json')).toThrow(ScanError);
  });

  it('throws ScanError on a non-string range', () => {
    expect(() =>
      scanPackageJson(JSON.stringify({ dependencies: { a: { weird: true } } })),
    ).toThrow(/Expected string range/);
  });
});

describe('scanPackageLock', () => {
  it('emits resolved pins from the packages map (lockfileVersion 3)', () => {
    const pins = scanPackageLock(fixture('package-lock.json'));
    const map = byName(pins);

    expect(map.get('express')?.version).toBe('4.18.2');
    expect(map.get('express')?.source).toBe('locked');
    expect(map.get('express')?.dev).toBe(false);
    expect(map.get('vitest')?.dev).toBe(true);
    // Nested transitive dep under node_modules/express/node_modules/qs
    expect(map.get('qs')?.version).toBe('6.11.0');
    // Workspace link entries carry no version and are skipped
    expect(map.has('workspace-link')).toBe(false);
    // Root package entry ("") is skipped
    expect(pins.every((p) => p.name !== '')).toBe(true);
  });

  it('falls back to the v1 dependencies tree', () => {
    const v1 = JSON.stringify({
      name: 'x',
      lockfileVersion: 1,
      dependencies: {
        lodash: { version: '4.17.21' },
        express: {
          version: '4.18.2',
          requires: { dependencies: { qs: { version: '6.11.0' } } },
        },
      },
    });
    const pins = scanPackageLock(v1);
    const map = byName(pins);
    expect(map.get('lodash')?.version).toBe('4.17.21');
    expect(map.get('qs')?.version).toBe('6.11.0');
  });

  it('throws ScanError when neither packages nor dependencies exist', () => {
    expect(() => scanPackageLock(JSON.stringify({ name: 'x' }))).toThrow(
      ScanError,
    );
  });
});

describe('scanRequirementsTxt', () => {
  it('parses exact pins, extras, markers and comments', () => {
    const pins = scanRequirementsTxt(fixture('requirements.txt'));
    const map = byName(pins);

    const flask = map.get('flask');
    expect(flask).toMatchObject({
      ecosystem: 'pypi',
      name: 'flask',
      version: '3.0.0',
      range: '==3.0.0',
      source: 'resolved',
      dev: false,
      file: 'requirements.txt',
    });

    // Extras stripped, marker ignored, name normalized
    expect(map.get('requests')?.version).toBe('2.31.0');
    // -r includes and comments are skipped
    expect(map.has('dev-requirements.txt')).toBe(false);
    expect(map.get('pytest')?.version).toBe('8.1.1');
  });

  it('keeps non-== specifiers as declared ranges with null version', () => {
    const pins = scanRequirementsTxt(fixture('requirements.txt'));
    const map = byName(pins);
    expect(map.get('django')?.version).toBeNull();
    expect(map.get('django')?.range).toBe('~=5.0');
    expect(map.get('django')?.source).toBe('declared');
    expect(map.get('numpy')?.range).toBe('>=1.26,<2.0');
  });

  it('normalizes PEP 503 names', () => {
    expect(normalizePypiName('Zope.Interface')).toBe('zope-interface');
    expect(normalizePypiName('typing_Extensions')).toBe('typing-extensions');
  });
});

describe('scanPoetryLock', () => {
  it('emits one resolved pin per [[package]] entry', () => {
    const pins = scanPoetryLock(fixture('poetry.lock'));
    const map = byName(pins);
    expect(pins).toHaveLength(3);

    const flask = map.get('flask');
    expect(flask).toMatchObject({
      ecosystem: 'pypi',
      name: 'flask', // normalized from "Flask"
      version: '3.0.0',
      source: 'locked',
      dev: false,
      file: 'poetry.lock',
    });
    expect(map.get('pytest')?.dev).toBe(true);
    expect(map.get('black')?.dev).toBe(true);
  });

  it('throws ScanError on a lockfile without packages', () => {
    expect(() => scanPoetryLock('[metadata]\nlock-version = "2.0"\n')).toThrow(
      ScanError,
    );
  });
});

describe('parseToml', () => {
  it('parses tables, arrays of tables, strings, numbers and booleans', () => {
    const doc = parseToml(
      [
        '[meta]',
        'lock-version = "2.0"',
        'python-versions = ">=3.8"',
        '',
        '[[package]]',
        'name = "flask"',
        'version = "3.0.0"',
        'optional = false',
        'dependencies = ["werkzeug", "jinja2"]',
        '',
        '[[package]]',
        'name = "pytest"',
        'version = "8.1.1"',
      ].join('\n'),
    );
    const meta = doc['meta'] as Record<string, unknown>;
    expect(meta['lock-version']).toBe('2.0');
    const packages = doc['package'] as Record<string, unknown>[];
    expect(packages).toHaveLength(2);
    expect(packages[0]?.['name']).toBe('flask');
    expect(packages[0]?.['optional']).toBe(false);
    expect(packages[0]?.['dependencies']).toEqual(['werkzeug', 'jinja2']);
    expect(packages[1]?.['name']).toBe('pytest');
  });

  it('throws on malformed input', () => {
    expect(() => parseToml('this is not toml')).toThrow();
  });
});

describe('scanManifest / manifestKind', () => {
  it('recognizes supported file names', () => {
    expect(manifestKind('package.json')).toBe('package.json');
    expect(manifestKind('some/dir/package-lock.json')).toBe(
      'package-lock.json',
    );
    expect(manifestKind('requirements.txt')).toBe('requirements.txt');
    expect(manifestKind('poetry.lock')).toBe('poetry.lock');
    expect(manifestKind('yarn.lock')).toBeNull();
  });

  it('dispatches to the right scanner', () => {
    const pins = scanManifest('requirements.txt', 'flask==3.0.0\n');
    expect(pins[0]).toMatchObject({ name: 'flask', version: '3.0.0' });
  });

  it('throws on unsupported manifests', () => {
    expect(() => scanManifest('yarn.lock', '')).toThrow(ScanError);
  });
});

describe('mergePins', () => {
  it('attaches declared ranges to locked pins and keeps orphans', () => {
    const declared = scanPackageJson(fixture('package.json'));
    const locked = scanPackageLock(fixture('package-lock.json'));
    const merged = mergePins(declared, locked);
    const map = byName(merged);

    const express = map.get('express');
    expect(express?.version).toBe('4.18.2');
    expect(express?.range).toBe('^4.18.2');
    expect(express?.source).toBe('locked');

    // qs is locked but not declared
    expect(map.get('qs')?.range).toBeNull();
    // fsevents is declared but not locked
    expect(map.get('fsevents')?.version).toBeNull();
    expect(map.get('fsevents')?.range).toBe('^2.3.3');
  });
});