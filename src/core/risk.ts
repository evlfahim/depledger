/**
 * Risk scorer: turns the facts about a proposed bump (semver distance,
 * CVE severity, changelog breaking-entry count, pin age, test coverage)
 * into a single 0..100 score with an explicit, testable weighting and
 * named risk bands.
 *
 * Design rules:
 *  - Every weight is explicit and exported; nothing is hidden in code.
 *  - Each factor is normalized to 0..1 before weighting, so the weights
 *    are directly comparable and the total is bounded.
 *  - Test coverage acts as a relief: a covered package has part of its
 *    score subtracted, because a failing bump is caught immediately.
 *  - Pure module: no DOM, no editor APIs, no filesystem access.
 */

import type { Advisory, Severity } from './adapters.js';
import type { EntryCounts } from './changelog.js';
import { bumpKind, type BumpKind } from './semver.js';

// ---------------------------------------------------------------------------
// Weights
// ---------------------------------------------------------------------------

/**
 * Explicit weights for each risk factor. The four additive factors are
 * fractions of the total score; `testCoverageRelief` is the fraction of
 * the gross score subtracted when the package is covered by tests.
 */
export interface RiskWeights {
  /** How far the version is moving (patch/minor/major/prerelease). */
  readonly semverDistance: number;
  /** Worst CVE severity affecting the current pin. */
  readonly cveSeverity: number;
  /** Number of breaking changelog entries between the versions. */
  readonly breakingEntries: number;
  /** How stale the pin is (older pins drift further from upstream). */
  readonly pinAge: number;
  /** Fraction of the gross score removed when the package is tested. */
  readonly testCoverageRelief: number;
}

/**
 * Default weights. Rationale:
 *  - semver distance and CVE severity dominate (30% each): a major jump or
 *    a known vulnerability are the two strongest signals of a risky bump.
 *  - breaking changelog entries are next (25%): concrete evidence of API churn.
 *  - pin age is context, not danger (15%): a stale pin makes every other
 *    factor worse but is not itself a breaking change.
 *  - test coverage relieves 20% of the gross score: covered packages fail
 *    fast, so the same bump is safer to attempt.
 */
export const DEFAULT_RISK_WEIGHTS: RiskWeights = {
  semverDistance: 0.3,
  cveSeverity: 0.3,
  breakingEntries: 0.25,
  pinAge: 0.15,
  testCoverageRelief: 0.2,
};

/** Validate that weights are sane fractions; throws on nonsense input. */
export function validateWeights(weights: RiskWeights): RiskWeights {
  for (const [key, value] of Object.entries(weights)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(
        `Risk weight "${key}" must be a number in [0, 1], got ${String(value)}`,
      );
    }
  }
  return weights;
}

// ---------------------------------------------------------------------------
// Factor normalization (each factor -> 0..1)
// ---------------------------------------------------------------------------

/** Per-bump-kind distance scores. Major is the maximum. */
const BUMP_DISTANCE: Record<BumpKind, number> = {
  none: 0,
  patch: 0.2,
  minor: 0.5,
  prerelease: 0.8,
  major: 1,
};

/** Normalize the semver distance between two versions to 0..1. */
export function semverDistanceScore(from: string, to: string): number {
  return BUMP_DISTANCE[bumpKind(from, to)];
}

/** Per-severity CVE scores; critical is the maximum. */
const SEVERITY_SCORE: Record<Severity, number> = {
  critical: 1,
  high: 0.75,
  moderate: 0.5,
  low: 0.25,
  unknown: 0.1,
};

/**
 * Normalize a list of advisories to 0..1 using the worst severity present.
 * An empty list scores 0.
 */
export function cveSeverityScore(advisories: readonly Advisory[]): number {
  let worst = 0;
  for (const advisory of advisories) {
    worst = Math.max(worst, SEVERITY_SCORE[advisory.severity]);
  }
  return worst;
}

/** Number of breaking changelog entries at which the factor saturates. */
export const BREAKING_SATURATION = 5;

/** Normalize a breaking-entry count to 0..1 (saturates at 5 entries). */
export function breakingEntriesScore(count: number): number {
  if (count <= 0) return 0;
  return Math.min(1, count / BREAKING_SATURATION);
}

/** Days of pin age at which the staleness factor saturates. */
export const PIN_AGE_SATURATION_DAYS = 365;

/** Normalize pin age (in days) to 0..1 (saturates at one year). */
export function pinAgeScore(ageDays: number): number {
  if (ageDays <= 0) return 0;
  return Math.min(1, ageDays / PIN_AGE_SATURATION_DAYS);
}

/**
 * Extract the breaking-entry count from changelog diff counts. Returns 0
 * when no diff is available (unknown changelog is treated as no evidence,
 * not as breaking).
 */
export function breakingCountFromDiff(counts: EntryCounts | null): number {
  return counts === null ? 0 : counts.breaking;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** Named risk bands, ordered from least to most risky. */
export type RiskBand = 'low' | 'moderate' | 'high' | 'critical';

/** Band thresholds on the 0..100 score. A score >= threshold lands in the band. */
export interface RiskBands {
  readonly moderate: number;
  readonly high: number;
  readonly critical: number;
}

/** Default band thresholds: 25 / 50 / 75. */
export const DEFAULT_RISK_BANDS: RiskBands = {
  moderate: 25,
  high: 50,
  critical: 75,
};

/** Map a 0..100 score onto a band using the given thresholds. */
export function bandForScore(score: number, bands: RiskBands = DEFAULT_RISK_BANDS): RiskBand {
  if (score >= bands.critical) return 'critical';
  if (score >= bands.high) return 'high';
  if (score >= bands.moderate) return 'moderate';
  return 'low';
}

/** Everything needed to score one proposed bump. */
export interface RiskInput {
  /** Currently pinned version. */
  readonly from: string;
  /** Proposed target version. */
  readonly to: string;
  /** Advisories affecting the current pin (from a DataSource). */
  readonly advisories?: readonly Advisory[];
  /** Breaking-entry count from the changelog diff (0 when unknown). */
  readonly breakingCount?: number;
  /** Age of the current pin in days (0 when unknown). */
  readonly pinAgeDays?: number;
  /** Whether the package is covered by the project's test suite. */
  readonly coveredByTests?: boolean;
}

/** Per-factor breakdown of a score, all values in 0..1 before weighting. */
export interface RiskBreakdown {
  readonly semverDistance: number;
  readonly cveSeverity: number;
  readonly breakingEntries: number;
  readonly pinAge: number;
  /** Weighted contribution of each factor to the final score (0..100 scale). */
  readonly contributions: {
    readonly semverDistance: number;
    readonly cveSeverity: number;
    readonly breakingEntries: number;
    readonly pinAge: number;
  };
  /** Points subtracted because the package is covered by tests. */
  readonly coverageRelief: number;
}

/** A complete risk assessment for one proposed bump. */
export interface RiskAssessment {
  /** Final score, clamped to [0, 100], rounded to 1 decimal. */
  readonly score: number;
  readonly band: RiskBand;
  readonly from: string;
  readonly to: string;
  readonly bump: BumpKind;
  readonly coveredByTests: boolean;
  readonly weights: RiskWeights;
  readonly breakdown: RiskBreakdown;
  /** One-line human explanation of the score. */
  readonly rationale: string;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Score a proposed bump. Pure function: all facts arrive via `RiskInput`,
 * weights and bands are explicit parameters with exported defaults.
 */
export function scoreRisk(
  input: RiskInput,
  options: { weights?: RiskWeights; bands?: RiskBands } = {},
): RiskAssessment {
  const weights = validateWeights(options.weights ?? DEFAULT_RISK_WEIGHTS);
  const bands = options.bands ?? DEFAULT_RISK_BANDS;

  const advisories = input.advisories ?? [];
  const breakingCount = input.breakingCount ?? 0;
  const pinAgeDays = input.pinAgeDays ?? 0;
  const covered = input.coveredByTests ?? false;

  const factors = {
    semverDistance: semverDistanceScore(input.from, input.to),
    cveSeverity: cveSeverityScore(advisories),
    breakingEntries: breakingEntriesScore(breakingCount),
    pinAge: pinAgeScore(pinAgeDays),
  };

  const contributions = {
    semverDistance: factors.semverDistance * weights.semverDistance * 100,
    cveSeverity: factors.cveSeverity * weights.cveSeverity * 100,
    breakingEntries: factors.breakingEntries * weights.breakingEntries * 100,
    pinAge: factors.pinAge * weights.pinAge * 100,
  };

  const gross =
    contributions.semverDistance +
    contributions.cveSeverity +
    contributions.breakingEntries +
    contributions.pinAge;

  const coverageRelief = covered ? gross * weights.testCoverageRelief : 0;
  const score = Math.min(100, Math.max(0, round1(gross - coverageRelief)));

  const rationaleParts: string[] = [];
  if (factors.semverDistance > 0) rationaleParts.push(`${input.from} -> ${input.to} (${bumpKind(input.from, input.to)} bump)`);
  if (advisories.length > 0) {
    const worst = advisories.reduce<Severity>((acc, a) =>
      SEVERITY_SCORE[a.severity] > SEVERITY_SCORE[acc] ? a.severity : acc,
    'unknown');
    rationaleParts.push(`${advisories.length} advisory/ies (worst: ${worst})`);
  }
  if (breakingCount > 0) rationaleParts.push(`${breakingCount} breaking changelog entr${breakingCount === 1 ? 'y' : 'ies'}`);
  if (pinAgeDays > 0) rationaleParts.push(`pin is ${pinAgeDays}d old`);
  if (covered) rationaleParts.push('covered by tests (-' + round1(coverageRelief) + ')');
  const rationale = rationaleParts.length > 0 ? rationaleParts.join('; ') : 'no risk factors detected';

  return {
    score,
    band: bandForScore(score, bands),
    from: input.from,
    to: input.to,
    bump: bumpKind(input.from, input.to),
    coveredByTests: covered,
    weights,
    breakdown: {
      semverDistance: factors.semverDistance,
      cveSeverity: factors.cveSeverity,
      breakingEntries: factors.breakingEntries,
      pinAge: factors.pinAge,
      contributions,
      coverageRelief: round1(coverageRelief),
    },
    rationale,
  };
}

/**
 * Convenience: score a bump from changelog diff counts directly.
 * `counts` may be null when no changelog was available.
 */
export function scoreRiskFromDiff(
  input: Omit<RiskInput, 'breakingCount'>,
  counts: EntryCounts | null,
  options: { weights?: RiskWeights; bands?: RiskBands } = {},
): RiskAssessment {
  return scoreRisk(
    { ...input, breakingCount: breakingCountFromDiff(counts) },
    options,
  );
}