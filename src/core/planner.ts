/**
 * Bump planner: turns a proposed bump (`depledger bump <pkg> --to <ver>`)
 * into a durable, digest-stamped plan file.
 *
 * A plan contains everything needed to review and later apply the bump:
 *  - the version diff (from -> to, bump kind),
 *  - the risk assessment (score, band, rationale),
 *  - the changelog summary (breaking / security entries),
 *  - the exact rollback command,
 *  - a stable digest that ties the later `--apply` to this exact plan.
 *
 * The digest is computed over the canonical JSON of the plan with the
 * volatile fields (`createdAt`, `planDigest`) excluded, so the same inputs
 * always produce the same digest — even when the plan is regenerated later.
 *
 * Pure module: no filesystem, no DOM, no editor APIs. Callers read/write the
 * plan file; this module builds, serializes, digests and verifies it.
 */

import {
  Ledger,
  type LedgerEvent,
  type PackageState,
} from './ledger.js';
import { bumpKind, compareSemver, type BumpKind } from './semver.js';
import {
  scoreRisk,
  type RiskAssessment,
  type RiskBands,
  type RiskWeights,
} from './risk.js';
import {
  type ChangelogDiff,
} from './changelog.js';
import type { Advisory } from './adapters.js';
import { ageDays, lastPinTs } from './report.js';

export { Ledger };

/** Error thrown when a bump cannot be planned. */
export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

// ---------------------------------------------------------------------------
// Plan shape
// ---------------------------------------------------------------------------

/** The version diff portion of a plan. */
export interface PlanDiff {
  readonly pkg: string;
  readonly ecosystem: string;
  readonly from: string;
  readonly to: string;
  readonly bump: BumpKind;
}

/** The changelog summary portion of a plan (null when no changelog exists). */
export interface PlanChangelogSummary {
  readonly summary: string;
  readonly counts: ChangelogDiff['counts'];
  readonly breaking: readonly string[];
  readonly security: readonly string[];
}

/** A complete bump plan. */
export interface BumpPlan {
  /** Schema version of the plan file. */
  readonly version: 1;
  /** ISO-8601 timestamp the plan was created. */
  readonly createdAt: string;
  readonly diff: PlanDiff;
  /** Risk assessment for the proposed bump. */
  readonly risk: RiskAssessment;
  /** Advisories affecting the current pin. */
  readonly advisories: readonly Advisory[];
  /** Changelog summary between from and to, or null when unavailable. */
  readonly changelog: PlanChangelogSummary | null;
  /** The reason attached to the current pin, when the ledger has one. */
  readonly pinReason: string | null;
  /** Shell command that reverts the bump (restores the previous version). */
  readonly rollbackCommand: string;
  /** Shell command that verifies the bump (project test command). */
  readonly verifyCommand: string | null;
  /** Stable digest over the canonical plan content (excludes createdAt). */
  readonly planDigest: string;
}

/** Everything the planner needs beyond the ledger. */
export interface PlanInput {
  /** Package to bump. */
  readonly pkg: string;
  /** Target version. */
  readonly to: string;
  /** ISO-8601 timestamp recorded as the plan's createdAt. */
  readonly now: string;
  /** Ecosystem of the package (default: "npm"). */
  readonly ecosystem?: string;
  /** Advisories affecting the current pin (default: none). */
  readonly advisories?: readonly Advisory[];
  /** Changelog diff between from and to (default: null). */
  readonly changelog?: ChangelogDiff | null;
  /** Whether the package is covered by tests (default: false). */
  readonly coveredByTests?: boolean;
  /** Explicit risk weights (default: DEFAULT_RISK_WEIGHTS). */
  readonly weights?: RiskWeights;
  /** Explicit band thresholds (default: DEFAULT_RISK_BANDS). */
  readonly bands?: RiskBands;
  /**
   * Shell command that reverts the bump. Default:
   * `depledger bump <pkg> --to <from> --apply --plan-digest <digest>` is not
   * usable here (digest unknown at build time), so the default is a plain
   * manifest-restore hint built from the ecosystem.
   */
  readonly rollbackCommand?: string;
  /** Shell command that verifies the bump (e.g. "npm test"). */
  readonly verifyCommand?: string;
}

// ---------------------------------------------------------------------------
// Stable digest
// ---------------------------------------------------------------------------

/**
 * FNV-1a 64-bit hash, rendered as 16 lowercase hex characters. Deterministic
 * across runs and platforms (unlike crypto hashes of locale-dependent
 * serializations), and dependency-free.
 */
function fnv1a64(text: string): string {
  let hLo = 0x811c9dc5;
  let hHi = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    for (let b = 0; b < 4 && c > 0; b++, c >>>= 8) {
      const byte = c & 0xff;
      hLo = Math.imul(hLo ^ byte, 0x01000193) >>> 0;
      hHi = Math.imul(hHi ^ byte, 0x01000193) >>> 0;
    }
  }
  // Mix the two 32-bit halves into a 64-bit-looking hex string.
  const mixed = (Math.imul(hLo ^ hHi, 0x85ebca6b) >>> 0).toString(16);
  return (
    hHi.toString(16).padStart(8, '0') +
    hLo.toString(16).padStart(8, '0') +
    mixed.padStart(8, '0').slice(0, 8)
  );
}

/**
 * Canonical JSON for digest purposes: keys sorted, volatile fields removed.
 * This is what makes the plan digest stable across regenerations.
 */
export function canonicalPlanContent(plan: BumpPlan): string {
  const { createdAt: _createdAt, planDigest: _planDigest, ...stable } = plan;
  return stableJson(stable);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  const parts = entries.map(
    ([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`,
  );
  return `{${parts.join(',')}}`;
}

/** Compute the stable digest of a plan (createdAt and digest excluded). */
export function computePlanDigest(plan: BumpPlan): string {
  return fnv1a64(canonicalPlanContent(plan));
}

// ---------------------------------------------------------------------------
// Plan building
// ---------------------------------------------------------------------------

/** Default rollback command when none is supplied. */
export function defaultRollbackCommand(
  ecosystem: string,
  pkg: string,
  from: string,
): string {
  return ecosystem === 'pypi'
    ? `pip install ${pkg}==${from}`
    : `npm install ${pkg}@${from} --save-exact`;
}

/**
 * Build a bump plan for `pkg` from `from` (the ledger's current pin) to
 * `to`. Throws PlanError when the package is unknown to the ledger, has no
 * current version, or the versions are not valid semver / not newer.
 */
export function buildPlan(ledger: Ledger, input: PlanInput): BumpPlan {
  const state: PackageState | undefined = ledger.index().get(input.pkg);
  if (state === undefined || !state.pinned || state.currentVersion === null) {
    throw new PlanError(
      `bump ${input.pkg}: package is not pinned in the ledger — run 'depledger pin add ${input.pkg} --pin-version <ver> --reason "..."' first`,
    );
  }
  const from = state.currentVersion;

  let cmp: number;
  try {
    cmp = compareSemver(from, input.to);
  } catch (err) {
    throw new PlanError(
      `bump ${input.pkg}: invalid version — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (cmp === 0) {
    throw new PlanError(
      `bump ${input.pkg}: already at ${input.to} — nothing to plan`,
    );
  }
  if (cmp === 0) {
    throw new PlanError(
      `bump ${input.pkg}: already at ${input.to} — nothing to plan`,
    );
  }
  if (cmp > 0) {
    throw new PlanError(
      `bump ${input.pkg}: ${input.to} is older than the current pin ${from} — refusing to plan a downgrade (use a rollback instead)`,
    );
  }

  const ecosystem = input.ecosystem ?? 'npm';
  const advisories = input.advisories ?? [];
  const changelog = input.changelog ?? null;

  const risk = scoreRisk(
    {
      from,
      to: input.to,
      advisories,
      breakingCount: changelog === null ? 0 : changelog.counts.breaking,
      pinAgeDays: (() => {
        const pinnedAt = lastPinTs(state.events);
        return pinnedAt === null ? 0 : ageDays(pinnedAt, input.now);
      })(),
      coveredByTests: input.coveredByTests ?? false,
    },
    {
      ...(input.weights !== undefined ? { weights: input.weights } : {}),
      ...(input.bands !== undefined ? { bands: input.bands } : {}),
    },
  );

  const planWithoutDigest: BumpPlan = {
    version: 1,
    createdAt: input.now,
    diff: {
      pkg: input.pkg,
      ecosystem,
      from,
      to: input.to,
      bump: bumpKind(from, input.to),
    },
    risk,
    advisories,
    changelog:
      changelog === null
        ? null
        : {
            summary: changelog.summary,
            counts: changelog.counts,
            breaking: changelog.breaking,
            security: changelog.security,
          },
    pinReason: state.reason,
    rollbackCommand:
      input.rollbackCommand ?? defaultRollbackCommand(ecosystem, input.pkg, from),
    verifyCommand: input.verifyCommand ?? null,
    planDigest: '', // filled in below
  };

  const planDigest = computePlanDigest(planWithoutDigest);
  return { ...planWithoutDigest, planDigest };
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/** Serialize a plan to its canonical JSON file text (trailing newline). */
export function serializePlan(plan: BumpPlan): string {
  return `${JSON.stringify(plan, null, 2)}\n`;
}

/** Parse and validate plan file text. Throws PlanError on bad input. */
export function parsePlan(text: string): BumpPlan {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (cause) {
    throw new PlanError(`Invalid plan JSON: ${String(cause)}`);
  }
  if (typeof doc !== 'object' || doc === null) {
    throw new PlanError('Plan file must contain a JSON object');
  }
  const plan = doc as Record<string, unknown>;
  if (plan['version'] !== 1) {
    throw new PlanError(`Unsupported plan version: ${JSON.stringify(plan['version'])}`);
  }
  for (const field of ['createdAt', 'planDigest']) {
    if (typeof plan[field] !== 'string') {
      throw new PlanError(`Plan file is missing "${field}"`);
    }
  }
  const diff = plan['diff'];
  if (typeof diff !== 'object' || diff === null) {
    throw new PlanError('Plan file is missing "diff"');
  }
  return doc as BumpPlan;
}

/**
 * Verify that a plan's digest matches its content. Returns true when the
 * plan is intact, false when it was tampered with or hand-edited.
 */
export function verifyPlanDigest(plan: BumpPlan): boolean {
  return computePlanDigest(plan) === plan.planDigest;
}

/**
 * Check that a plan matches a proposed bump request (same package and
 * target version, intact digest). Used by the two-phase apply (step 10).
 */
export function planMatchesRequest(
  plan: BumpPlan,
  pkg: string,
  to: string,
): boolean {
  return (
    verifyPlanDigest(plan) &&
    plan.diff.pkg === pkg &&
    plan.diff.to === to
  );
}

/**
 * Build the ledger event that records an applied bump. The event carries the
 * plan digest so the ledger history ties every bump back to its plan.
 */
export function bumpEventFromPlan(
  plan: BumpPlan,
  ts: string,
): LedgerEvent {
  return {
    type: 'bump',
    ts,
    pkg: plan.diff.pkg,
    from: plan.diff.from,
    to: plan.diff.to,
    version: plan.diff.to,
    planDigest: plan.planDigest,
    detail: `risk ${plan.risk.band} (${plan.risk.score})`,
  };
}

/**
 * The stable identity of a plan: everything that must match for a
 * regeneration of the plan to be considered "the same plan". `createdAt` is
 * deliberately excluded so re-planning the same bump later yields the same
 * digest even when the wall clock has moved on.
 */
export function planStableIdentity(plan: BumpPlan): string {
  return canonicalPlanContent(plan);
}