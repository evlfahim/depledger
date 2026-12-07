import { describe, expect, it } from 'vitest';
import { bumpKind, compareSemver, formatSemver, parseSemver } from '../src/core/index.js';
import { viewerStatus } from '../src/web/viewer.js';

describe('depledger scaffold smoke test', () => {
  it('parses and formats semver', () => {
    expect(parseSemver('1.2.3')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
    });
    expect(formatSemver(parseSemver('v2.0.0-rc.1'))).toBe('2.0.0-rc.1');
  });

  it('orders versions correctly', () => {
    expect(compareSemver('1.0.0', '1.0.1')).toBe(-1);
    expect(compareSemver('2.0.0', '1.99.99')).toBe(1);
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('1.0.0-rc.1', '1.0.0')).toBe(-1);
  });

  it('classifies bump kinds', () => {
    expect(bumpKind('1.2.3', '1.2.4')).toBe('patch');
    expect(bumpKind('1.2.3', '1.3.0')).toBe('minor');
    expect(bumpKind('1.2.3', '2.0.0')).toBe('major');
    expect(bumpKind('1.2.3', '1.2.3')).toBe('none');
  });

  it('rejects invalid semver', () => {
    expect(() => parseSemver('not-a-version')).toThrow(/Invalid semver/);
  });

  it('has the web viewer shell in place', () => {
    expect(viewerStatus(4310, '127.0.0.1')).toContain('depledger-viewer');
  });
});