/**
 * `depledger audit --ci` policy gate.
 *
 * The audit turns the ledger (plus optional advisory lookups) into a list of
 * policy violations and a verdict, with distinct exit codes so CI can tell
 * the failure modes apart:
 *
 *   0  — clean: no violations
 *   1  — usage/IO error (bad policy config, unreadable ledger)
 *   2  — unexplained pin: a pinned package carries no reason
 *   3  — stale critical CVE: a critical advisory older than N days
 *   4  — risk above threshold: a pin's risk score exceeds the policy limit
 *
 * When several rules fail, the highest-severity exit code wins (2 < 3 < 4),
 * and every violation is still reported so one run explains everything.
 *
 * Pure module: no filesystem, no DOM, no editor APIs. Advisory lookups are
 * injected as callbacks, so the same gate works offline (fixtures), from a
 * cache, or live.
 */

import {
  Ledger,
  type PackageState,
} from './ledger.js';
import { lintReasons, type ReasonFinding } from './reasons.js';
import {
  scoreRisk,
  type RiskAssessment,
  type RiskBands,
  type RiskWeights,
} from './risk.js';
import { worstSeverity } from './report.js';
import type { Advisory, Severity } from './adapters.js';

export { Ledger };

// ---------------------------------------------------------------------------
// Exit codes
// ---------------------------------------------------------------------------

/** Distinct audit exit codes. */
export const AUDIT_EXIT = {
  /** Clean: no violations. */
  clean: 0,
  /** Usage/IO error: bad policy config or unreadable ledger. */
  usage: 1,
  /** Unexplained pin: a pinned package carries no reason. */
  unexplainedPin: 2,
  /** Stale critical CVE: critical advisory older than N days. */
  staleCriticalCve: 3,
  /** Risk above threshold: a pin's risk score exceeds the policy limit. */
  riskAboveThreshold: 4,
} as const;

/** The violation kinds the audit can produce. */
export type AuditViolationKind =
  | 'unexplained-pin'
  | 'stale-critical-cve'
  | 'risk-above-threshold';

/** A single policy violation found by the audit. */
export interface AuditViolation {
  readonly kind: AuditViolationKind;
  readonly pkg: string;
  /** Version the violation refers to, when known. */
  readonly version: string | null;
  /** Exit code this violation maps to. */
  readonly exitCode: number;
  /** Human-readable explanation. */
  readonly message: string;
  /** The advisory involved, for stale-critical-cve violations. */
  readonly advisory?: Advisory;
  /** The risk assessment involved, for risk-above-threshold violations. */
  readonly risk?: RiskAssessment;
}

// ---------------------------------------------------------------------------
// Policy configuration
// ---------------------------------------------------------------------------

/** Policy configuration for the audit gate. */
export interface AuditPolicy {
  /**
   * A critical advisory older than this many days is a violation.
   * Default: 30. Set to 0 to flag every critical advisory.
   */
  readonly criticalCveMaxAgeDays: number;
  /**
   * Maximum acceptable risk score for a pin (0..100). A pin scoring above
   * this is a violation. Default: 75 (the "critical" band threshold).
   */
  readonly maxRiskScore: number;
  /**
   * Minimum meaningful reason length for the unexplained-pin rule.
   * Default: 8 (matches `lintReasons`).
   */
  readonly minReasonLength: number;
  /**
   * When true, weak reasons (present but shorter than `minReasonLength`)
   * also count as unexplained pins. Default: false.
   */
  readonly flagWeakReasons: boolean;
  /**
   * When true, only the reason rule runs (no advisory or risk lookups).
   * Useful for fast pre-commit checks. Default: false.
   */
  readonly reasonsOnly: boolean;
}

/** Default policy: 30-day critical CVE window, risk cap 75, reasons >= 8 chars. */
export const DEFAULT_AUDIT_POLICY: AuditPolicy = {
  criticalCveMaxAgeDays: 30,
  maxRiskScore: 75,
  minReasonLength: 8,
  flagWeakReasons: false,
  reasonsOnly: false,
};

/** Validate a policy config; throws on nonsense values. */
export function validateAuditPolicy(policy: AuditPolicy): AuditPolicy {
  const { criticalCveMaxAgeDays, maxRiskScore, minReasonLength } = policy;
  if (
    !Number.isFinite(criticalCveMaxAgeDays) ||
    criticalCveMaxAgeDays < 0
  ) {
    throw new Error(
      `audit policy: criticalCveMaxAgeDays must be a number >= 0, got ${String(criticalCveMaxAgeDays)}`,
    );
  }
  if (!Number.isFinite(maxRiskScore) || maxRiskScore < 0 || maxRiskScore > 100) {
    throw new Error(
      `audit policy: maxRiskScore must be a number in [0, 100], got ${String(maxRiskScore)}`,
    );
  }
  if (
    !Number.isFinite(minReasonLength) ||
    minReasonLength < 1 ||
    !Number.isInteger(minReasonLength)
  ) {
    throw new Error(
      `audit policy: minReasonLength must be a positive integer, got ${String(minReasonLength)}`,
    );
  }
  return policy;
}

/**
 * Parse a policy from plain config data (e.g. a JSON file). Unknown keys are
 * rejected so typos never silently weaken the gate.
 */
export function parseAuditPolicy(input: unknown): AuditPolicy {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('audit policy: expected a JSON object');
  }
  const doc = input as Record<string, unknown>;
  const known = new Set([
    'criticalCveMaxAgeDays',
    'maxRiskScore',
    'minReasonLength',
    'flagWeakReasons',
    'reasonsOnly',
  ]);
  for (const key of Object.keys(doc)) {
    if (!known.has(key)) {
      throw new Error(
        `audit policy: unknown key ${JSON.stringify(key)} (known keys: ${[...known].join(', ')})`,
      );
    }
  }
  const policy: AuditPolicy = {
    criticalCveMaxAgeDays:
      typeof doc['criticalCveMaxAgeDays'] === 'number'
        ? doc['criticalCveMaxAgeDays']
        : DEFAULT_AUDIT_POLICY.criticalCveMaxAgeDays,
    maxRiskScore:
      typeof doc['maxRiskScore'] === 'number'
        ? doc['maxRiskScore']
        : DEFAULT_AUDIT_POLICY.maxRiskScore,
    minReasonLength:
      typeof doc['minReasonLength'] === 'number'
        ? doc['minReasonLength']
        : DEFAULT_AUDIT_POLICY.minReasonLength,
    flagWeakReasons:
      typeof doc['flagWeakReasons'] === 'boolean'
        ? doc['flagWeakReasons']
        : DEFAULT_AUDIT_POLICY.flagWeakReasons,
    reasonsOnly:
      typeof doc['reasonsOnly'] === 'boolean'
        ? doc['reasonsOnly']
        : DEFAULT_AUDIT_POLICY.reasonsOnly,
  };
  return validateAuditPolicy(policy);
}

// ---------------------------------------------------------------------------
// Facts the audit needs beyond the ledger
// ---------------------------------------------------------------------------

/** External facts the audit consults (all injected; default to "no data"). */
export interface AuditFacts {
  /** ISO-8601 "now" used for CVE age and pin age (required for reproducibility). */
  readonly now: string;
  /** Advisories affecting one pinned version (default: none). */
  readonly advisoriesFor?: (
    pkg: string,
    version: string,
  ) => readonly Advisory[];
  /** Latest known version of a package, for bump-distance risk (default: unknown). */
  readonly latestFor?: (pkg: string) => string | null;
  /** Whether a package is covered by the project's test suite (default: false). */
  readonly coveredByTests?: (pkg: string) => boolean;
  /** Explicit risk weights (default: DEFAULT_RISK_WEIGHTS). */
  readonly weights?: RiskWeights;
  /** Explicit band thresholds (default: DEFAULT_RISK_BANDS). */
  readonly bands?: RiskBands;
}

// ---------------------------------------------------------------------------
// Individual rules
// ---------------------------------------------------------------------------

const MS_PER_DAY = 86_400_000;

/**
 * Age of an advisory in whole days: floor of (now - published) in days,
 * clamped at 0. Advisories without a publication date are treated as age 0
 * (unknown age is not stale).
 */
export function advisoryAgeDays(advisory: Advisory, now: string): number {
  if (advisory.published === null) return 0;
  const delta = Date.parse(now) - Date.parse(advisory.published);
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  return Math.floor(delta / MS_PER_DAY);
}

/**
 * Rule: flag every pin lacking a reason (and, when `flagWeakReasons` is set,
 * every pin whose reason is too thin).
 */
export function checkUnexplainedPins(
  ledger: Ledger,
  policy: AuditPolicy,
): AuditViolation[] {
  const lint = lintReasons(ledger, {
    minLength: policy.minReasonLength,
    ignoreWeak: !policy.flagWeakReasons,
  });
  return lint.findings.map((finding: ReasonFinding) => ({
    kind: 'unexplained-pin' as const,
    pkg: finding.pkg,
    version: finding.version,
    exitCode: AUDIT_EXIT.unexplainedPin,
    message: finding.message,
  }));
}

/**
 * Rule: flag every critical advisory older than `criticalCveMaxAgeDays`.
 * Advisories without a publication date are never flagged (unknown age).
 */
export function checkStaleCriticalCves(
  ledger: Ledger,
  policy: AuditPolicy,
  facts: AuditFacts,
): AuditViolation[] {
  const violations: AuditViolation[] = [];
  for (const state of ledger.index().values()) {
    if (!state.pinned || state.currentVersion === null) continue;
    const advisories =
      facts.advisoriesFor?.(state.pkg, state.currentVersion) ?? [];
    for (const advisory of advisories) {
      if (advisory.severity !== 'critical') continue;
      if (advisory.published === null) continue;
      const age = advisoryAgeDays(advisory, facts.now);
      if (age > policy.criticalCveMaxAgeDays) {
        violations.push({
          kind: 'stale-critical-cve',
          pkg: state.pkg,
          version: state.currentVersion,
          exitCode: AUDIT_EXIT.staleCriticalCve,
          message: `critical advisory ${advisory.id} affecting ${state.pkg}@${state.currentVersion} is ${age}d old (policy limit ${policy.criticalCveMaxAgeDays}d) — bump or mitigate${advisory.fixedIn !== null ? ` (fixed in ${advisory.fixedIn})` : ''}`,
          advisory,
        });
      }
    }
  }
  return violations;
}

/**
 * Rule: flag every pin whose risk score exceeds `maxRiskScore`. The score is
 * computed with the standard risk scorer: bump distance to the latest known
 * version, CVE severity, pin age and test coverage.
 */
export function checkRiskAboveThreshold(
  ledger: Ledger,
  policy: AuditPolicy,
  facts: AuditFacts,
): AuditViolation[] {
  const violations: AuditViolation[] = [];
  const states: PackageState[] = [...ledger.index().values()].sort((a, b) =>
    a.pkg.localeCompare(b.pkg),
  );
  for (const state of states) {
    if (!state.pinned || state.currentVersion === null) continue;
    const advisories =
      facts.advisoriesFor?.(state.pkg, state.currentVersion) ?? [];
    const latest = facts.latestFor?.(state.pkg) ?? null;
    const risk = scoreRisk(
      {
        from: state.currentVersion,
        // Without a known latest version there is no bump distance; scoring
        // the pin against itself keeps the CVE/age factors meaningful.
        to: latest ?? state.currentVersion,
        advisories,
        pinAgeDays: pinAgeDays(state, facts.now),
        coveredByTests: facts.coveredByTests?.(state.pkg) ?? false,
      },
      {
        ...(facts.weights !== undefined ? { weights: facts.weights } : {}),
        ...(facts.bands !== undefined ? { bands: facts.bands } : {}),
      },
    );
    if (risk.score > policy.maxRiskScore) {
      violations.push({
        kind: 'risk-above-threshold',
        pkg: state.pkg,
        version: state.currentVersion,
        exitCode: AUDIT_EXIT.riskAboveThreshold,
        message: `${state.pkg}@${state.currentVersion} scores ${risk.score} (${risk.band}) — above the policy limit ${policy.maxRiskScore}: ${risk.rationale}`,
        risk,
      });
    }
  }
  return violations;
}

/** Age of the current pin in whole days (0 when the pin date is unknown). */
function pinAgeDays(state: PackageState, now: string): number {
  let pinnedAt: string | null = null;
  for (const event of state.events) {
    const versionBearing =
      event.type === 'pin' ||
      event.type === 'bump' ||
      event.type === 'rollback' ||
      event.from !== undefined;
    if (versionBearing) pinnedAt = event.ts;
  }
  if (pinnedAt === null) return 0;
  const delta = Date.parse(now) - Date.parse(pinnedAt);
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  return Math.floor(delta / MS_PER_DAY);
}

// ---------------------------------------------------------------------------
// The audit gate
// ---------------------------------------------------------------------------

/** The verdict of a full audit run. */
export interface AuditResult {
  /** Every violation found, grouped by rule (reasons, CVEs, risk). */
  readonly violations: readonly AuditViolation[];
  /** True when there are no violations. */
  readonly clean: boolean;
  /**
   * The exit code for this run: 0 when clean, otherwise the highest-severity
   * violation's code (2 = unexplained pin, 3 = stale critical CVE,
   * 4 = risk above threshold).
   */
  readonly exitCode: number;
  /** The policy the audit ran with (echoed for scriptable output). */
  readonly policy: AuditPolicy;
  /** Per-package risk assessments for every pinned package (all rules ran). */
  readonly risks: ReadonlyMap<string, RiskAssessment>;
  /** Worst advisory severity per pinned package (null when no advisories). */
  readonly severities: ReadonlyMap<string, Severity | null>;
}

/**
 * Run the full audit gate over a ledger.
 *
 * Rules:
 *  1. unexplained pins (always),
 *  2. stale critical CVEs (skipped when `policy.reasonsOnly`),
 *  3. risk above threshold (skipped when `policy.reasonsOnly`).
 *
 * Throws Error on an invalid policy (the CLI maps that to exit code 1).
 */
export function runAudit(
  ledger: Ledger,
  policyInput: Partial<AuditPolicy> = {},
  facts: AuditFacts,
): AuditResult {
  const policy = validateAuditPolicy({ ...DEFAULT_AUDIT_POLICY, ...policyInput });

  const violations: AuditViolation[] = [
    ...checkUnexplainedPins(ledger, policy),
  ];

  // Per-package facts, computed once and shared by the risk rule and the
  // result echo.
  const risks = new Map<string, RiskAssessment>();
  const severities = new Map<string, Severity | null>();

  if (!policy.reasonsOnly) {
    violations.push(...checkStaleCriticalCves(ledger, policy, facts));

    for (const state of ledger.index().values()) {
      if (!state.pinned || state.currentVersion === null) continue;
      const advisories =
        facts.advisoriesFor?.(state.pkg, state.currentVersion) ?? [];
      const latest = facts.latestFor?.(state.pkg) ?? null;
      const risk = scoreRisk(
        {
          from: state.currentVersion,
          to: latest ?? state.currentVersion,
          advisories,
          pinAgeDays: pinAgeDays(state, facts.now),
          coveredByTests: facts.coveredByTests?.(state.pkg) ?? false,
        },
        {
          ...(facts.weights !== undefined ? { weights: facts.weights } : {}),
          ...(facts.bands !== undefined ? { bands: facts.bands } : {}),
        },
      );
      risks.set(state.pkg, risk);
      severities.set(state.pkg, worstSeverity(advisories));
    }

    violations.push(...checkRiskAboveThreshold(ledger, policy, facts));
  }

  // Highest-severity exit code wins: 2 < 3 < 4.
  const exitCode =
    violations.length === 0
      ? AUDIT_EXIT.clean
      : Math.max(...violations.map((v) => v.exitCode));

  return {
    violations,
    clean: violations.length === 0,
    exitCode,
    policy,
    risks,
    severities,
  };
}

/**
 * Convenience: audit a ledger given as JSONL text.
 */
export function runAuditJSONL(
  text: string,
  policyInput: Partial<AuditPolicy> = {},
  facts: AuditFacts,
): AuditResult {
  return runAudit(Ledger.fromJSONL(text), policyInput, facts);
}

/**
 * Render an audit result as human-readable lines (one per violation, plus a
 * verdict line). Used by the CLI's non-JSON output.
 */
export function formatAudit(result: AuditResult): string[] {
  const lines: string[] = [];
  for (const violation of result.violations) {
    lines.push(`${violation.kind}: ${violation.message}`);
  }
  if (result.clean) {
    lines.push('audit passed: no policy violations');
  } else {
    lines.push(
      `audit failed: ${result.violations.length} violation(s), exit code ${result.exitCode}`,
    );
  }
  return lines;
}

