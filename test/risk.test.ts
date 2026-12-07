import { describe, expect, it } from 'vitest';
import type { Advisory } from '../src/core/adapters.js';
import {
  bandForScore,
  breakingCountFromDiff,
  breakingEntriesScore,
  cveSeverityScore,
  DEFAULT_RISK_BANDS,
  DEFAULT_RISK_WEIGHTS,
  pinAgeScore,
  scoreRisk,
  scoreRiskFromDiff,
  semverDistanceScore,
  validateWeights,
  type RiskWeights,
} from '../src/core/risk.js';
import { diffChangelog, parseChangelog } from '../src/core/changelog.js';

function advisory(severity: Advisory['severity'], id = 'GHSA-x'): Advisory {
  return {
    id,
    aliases: [],
    summary: 'test advisory',
    severity,
    score: null,
    ecosystem: 'npm',
    fixedIn: null,
    published: null,
    url: null,
  };
}

describe('risk weights', () => {
  it('exposes explicit default weights that sum to 1 for the additive factors', () => {
    const additive =
      DEFAULT_RISK_WEIGHTS.semverDistance +
      DEFAULT_RISK_WEIGHTS.cveSeverity +
      DEFAULT_RISK_WEIGHTS.breakingEntries +
      DEFAULT_RISK_WEIGHTS.pinAge;
    expect(additive).toBeCloseTo(1, 10);
    expect(DEFAULT_RISK_WEIGHTS.testCoverageRelief).toBeGreaterThan(0);
    expect(DEFAULT_RISK_WEIGHTS.testCoverageRelief).toBeLessThan(1);
  });

  it('rejects weights outside [0, 1]', () => {
    const bad: RiskWeights = { ...DEFAULT_RISK_WEIGHTS, cveSeverity: 1.5 };
    expect(() => validateWeights(bad)).toThrow(/cveSeverity/);
    const negative: RiskWeights = { ...DEFAULT_RISK_WEIGHTS, pinAge: -0.1 };
    expect(() => validateWeights(negative)).toThrow(/pinAge/);
    expect(() => validateWeights(DEFAULT_RISK_WEIGHTS)).not.toThrow();
  });
});

describe('factor normalization', () => {
  it('scores semver distance: patch < minor < major, prerelease near major', () => {
    expect(semverDistanceScore('1.0.0', '1.0.0')).toBe(0);
    expect(semverDistanceScore('1.0.0', '1.0.1')).toBeLessThan(
      semverDistanceScore('1.0.0', '1.1.0'),
    );
    expect(semverDistanceScore('1.0.0', '1.1.0')).toBeLessThan(
      semverDistanceScore('1.0.0', '2.0.0'),
    );
    expect(semverDistanceScore('1.0.0', '2.0.0')).toBe(1);
  });

  it('scores CVE severity by worst advisory present', () => {
    expect(cveSeverityScore([])).toBe(0);
    expect(cveSeverityScore([advisory('low')])).toBeLessThan(
      cveSeverityScore([advisory('moderate')]),
    );
    expect(
      cveSeverityScore([advisory('low'), advisory('critical')]),
    ).toBe(cveSeverityScore([advisory('critical')]));
    expect(cveSeverityScore([advisory('critical')])).toBe(1);
  });

  it('saturates breaking-entry count and pin age', () => {
    expect(breakingEntriesScore(0)).toBe(0);
    expect(breakingEntriesScore(1)).toBeLessThan(breakingEntriesScore(3));
    expect(breakingEntriesScore(5)).toBe(1);
    expect(breakingEntriesScore(100)).toBe(1);
    expect(pinAgeScore(0)).toBe(0);
    expect(pinAgeScore(365)).toBe(1);
    expect(pinAgeScore(10_000)).toBe(1);
  });

  it('treats a missing changelog diff as zero breaking entries', () => {
    expect(breakingCountFromDiff(null)).toBe(0);
    const counts = { breaking: 3, security: 0, feat: 1, fix: 2, other: 0 };
    expect(breakingCountFromDiff(counts)).toBe(3);
  });
});

describe('band thresholds', () => {
  it('maps scores to bands at the default thresholds', () => {
    expect(bandForScore(0)).toBe('low');
    expect(bandForScore(24.9)).toBe('low');
    expect(bandForScore(25)).toBe('moderate');
    expect(bandForScore(49.9)).toBe('moderate');
    expect(bandForScore(50)).toBe('high');
    expect(bandForScore(74.9)).toBe('high');
    expect(bandForScore(75)).toBe('critical');
    expect(bandForScore(100)).toBe('critical');
    expect(DEFAULT_RISK_BANDS).toEqual({ moderate: 25, high: 50, critical: 75 });
  });

  it('honors custom thresholds', () => {
    expect(bandForScore(40, { moderate: 10, high: 20, critical: 30 })).toBe('critical');
  });
});

describe('scoreRisk', () => {
  it('produces a bounded 0..100 score with a breakdown and rationale', () => {
    const assessment = scoreRisk({
      from: '1.0.0',
      to: '2.0.0',
      advisories: [advisory('critical')],
      breakingCount: 4,
      pinAgeDays: 200,
    });
    expect(assessment.score).toBeGreaterThan(0);
    expect(assessment.score).toBeLessThanOrEqual(100);
    expect(assessment.band).toBe('critical');
    expect(assessment.bump).toBe('major');
    expect(assessment.breakdown.contributions.semverDistance).toBeGreaterThan(0);
    expect(assessment.rationale).toContain('major bump');
    expect(assessment.rationale).toContain('critical');
  });

  it('clamps the score at 100 even with extreme inputs', () => {
    const assessment = scoreRisk({
      from: '0.0.1',
      to: '99.0.0',
      advisories: [advisory('critical'), advisory('high')],
      breakingCount: 50,
      pinAgeDays: 5000,
    });
    expect(assessment.score).toBe(100);
  });

  it('scores a clean fresh patch bump as low risk', () => {
    const assessment = scoreRisk({ from: '1.2.3', to: '1.2.4' });
    expect(assessment.score).toBeLessThan(DEFAULT_RISK_BANDS.moderate);
    expect(assessment.band).toBe('low');
    expect(assessment.rationale).toContain('patch bump');
    // A no-op bump has no factors at all.
    expect(scoreRisk({ from: '1.2.3', to: '1.2.3' }).rationale).toBe(
      'no risk factors detected',
    );
  });

  it('reduces the score when the package is covered by tests', () => {
    const base = {
      from: '1.0.0',
      to: '2.0.0',
      advisories: [advisory('high')],
      breakingCount: 3,
      pinAgeDays: 300,
    };
    const uncovered = scoreRisk(base);
    const covered = scoreRisk({ ...base, coveredByTests: true });
    expect(covered.score).toBeLessThan(uncovered.score);
    expect(covered.breakdown.coverageRelief).toBeGreaterThan(0);
    expect(covered.rationale).toContain('covered by tests');
  });

  it('accepts custom weights and changes the ranking accordingly', () => {
    // With CVE weight zeroed, a CVE-heavy bump scores below a breaking-heavy one.
    const weights: RiskWeights = {
      semverDistance: 0.25,
      cveSeverity: 0,
      breakingEntries: 0.5,
      pinAge: 0.25,
      testCoverageRelief: 0,
    };
    const withCve = scoreRisk(
      { from: '1.0.0', to: '1.0.0', advisories: [advisory('critical')] },
      { weights },
    );
    const withBreaking = scoreRisk(
      { from: '1.0.0', to: '1.0.0', breakingCount: 5 },
      { weights },
    );
    expect(withCve.score).toBe(0);
    expect(withBreaking.score).toBeGreaterThan(withCve.score);
  });
});

describe('the headline comparison', () => {
  it('a major bump with a CVE and breaking entries strictly outscores a stale patch bump', () => {
    const dangerous = scoreRisk({
      from: '4.17.10',
      to: '5.0.0',
      advisories: [advisory('critical', 'GHSA-abc')],
      breakingCount: 6,
      pinAgeDays: 400,
    });
    const stalePatch = scoreRisk({
      from: '4.17.10',
      to: '4.17.11',
      advisories: [],
      breakingCount: 0,
      pinAgeDays: 400,
    });
    expect(dangerous.score).toBeGreaterThan(stalePatch.score);
    expect(dangerous.band).toBe('critical');
    expect(stalePatch.band).toBe('low');
    // The stale patch bump still gets *some* age contribution, but far less.
    expect(stalePatch.score).toBeGreaterThan(0);
    expect(stalePatch.score).toBeLessThan(dangerous.score / 2);
  });

  it('the same holds when the stale patch bump is covered by tests', () => {
    const dangerous = scoreRisk({
      from: '4.17.10',
      to: '5.0.0',
      advisories: [advisory('critical')],
      breakingCount: 6,
      pinAgeDays: 400,
    });
    const stalePatch = scoreRisk({
      from: '4.17.10',
      to: '4.17.11',
      pinAgeDays: 400,
      coveredByTests: true,
    });
    expect(dangerous.score).toBeGreaterThan(stalePatch.score);
  });
});

describe('scoreRiskFromDiff', () => {
  it('pulls the breaking count from a real changelog diff', async () => {
    const text = `# Changelog

## [2.0.0] - 2024-06-01
- Breaking: remove the legacy callback API
- Drop support for Node 14
- feat: add ESM entry point

## [1.5.0] - 2024-01-01
- fix: correct off-by-one in parser
`;
    const diff = diffChangelog(parseChangelog(text), '1.4.0', '2.0.0');
    expect(diff.counts.breaking).toBe(2);

    const assessment = scoreRiskFromDiff(
      { from: '1.4.0', to: '2.0.0', pinAgeDays: 100 },
      diff.counts,
    );
    expect(assessment.breakdown.breakingEntries).toBeCloseTo(2 / 5, 10);
    expect(assessment.rationale).toContain('2 breaking changelog entries');

    // A null diff contributes zero breaking entries.
    const noChangelog = scoreRiskFromDiff(
      { from: '1.4.0', to: '2.0.0' },
      null,
    );
    expect(noChangelog.breakdown.breakingEntries).toBe(0);
  });
});