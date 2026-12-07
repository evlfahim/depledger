/**
 * Reason capture and the "unexplained pin" lint rule.
 *
 * DepLedger's core promise is that every pin carries its *why*. This module
 * provides:
 *
 * - `recordPin` / `recordReason`: build and validate pin events (and the
 *   reason-only events that explain an existing pin) before they enter the
 *   ledger.
 * - `lintReasons`: the audit lint rule that flags every pin lacking a
 *   reason, plus pins whose recorded reason is too thin to be useful.
 *
 * Pure module: no filesystem, no DOM, no editor APIs.
 */

import {
  Ledger,
  type LedgerEvent,
} from './ledger.js';

export { Ledger };
export type { LedgerEvent };

/** A pin event that is missing its reason entirely. */
export interface MissingReasonFinding {
  readonly kind: 'missing-reason';
  readonly pkg: string;
  /** Version currently pinned, if known from the ledger. */
  readonly version: string | null;
  readonly message: string;
}

/** A pin whose recorded reason is present but too thin to be useful. */
export interface WeakReasonFinding {
  readonly kind: 'weak-reason';
  readonly pkg: string;
  readonly version: string | null;
  readonly reason: string;
  readonly message: string;
}

/** Any finding produced by the reason lint rule. */
export type ReasonFinding = MissingReasonFinding | WeakReasonFinding;

/** Options for `lintReasons`. */
export interface LintReasonsOptions {
  /**
   * Minimum meaningful length for a recorded reason (default 8). Reasons
   * shorter than this are flagged as `weak-reason`, not `missing-reason`.
   */
  readonly minLength?: number;
  /**
   * When true, weak reasons are not flagged (default false).
   */
  readonly ignoreWeak?: boolean;
}

/** Result of running the reason lint rule over a ledger. */
export interface LintReasonsResult {
  readonly findings: readonly ReasonFinding[];
  /** True when there is at least one `missing-reason` finding. */
  readonly hasUnexplainedPins: boolean;
}

/** Error thrown when a pin cannot be recorded because its reason is invalid. */
export class ReasonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReasonError';
  }
}

/** Normalize a reason string: trim whitespace, collapse internal runs. */
export function normalizeReason(reason: string): string {
  return reason.trim().replace(/\s+/g, ' ');
}

/**
 * Validate a reason string as acceptable for `pin add`.
 * Throws ReasonError when the reason is missing, blank or too short.
 */
export function assertValidReason(
  reason: string | undefined,
  pkg: string,
  minLength = 8,
): string {
  if (reason === undefined) {
    throw new ReasonError(
      `pin add ${pkg}: --reason is required (every pin must carry its why)`,
    );
  }
  const normalized = normalizeReason(reason);
  if (normalized.length === 0) {
    throw new ReasonError(
      `pin add ${pkg}: --reason must not be blank`,
    );
  }
  if (normalized.length < minLength) {
    throw new ReasonError(
      `pin add ${pkg}: --reason is too short (${normalized.length} chars, minimum ${minLength}) — explain why this pin exists`,
    );
  }
  return normalized;
}

/** Input for recording a pin. */
export interface RecordPinInput {
  readonly pkg: string;
  readonly version: string;
  readonly reason: string;
  readonly ts: string;
  readonly ecosystem?: string;
}

/**
 * Build a validated pin event carrying its reason.
 * Throws ReasonError when the reason is invalid.
 */
export function recordPin(input: RecordPinInput): LedgerEvent {
  const reason = assertValidReason(input.reason, input.pkg);
  const event: LedgerEvent = {
    type: 'pin',
    ts: input.ts,
    pkg: input.pkg,
    version: input.version,
    reason,
  };
  return input.ecosystem !== undefined
    ? { ...event, ecosystem: input.ecosystem }
    : event;
}

/**
 * Build a reason-only event that explains an existing pin without changing
 * its version. Recorded as a `note` event so the ledger stays append-only
 * and the pin's version history is untouched.
 */
export function recordReason(input: {
  readonly pkg: string;
  readonly reason: string;
  readonly ts: string;
}): LedgerEvent {
  const reason = assertValidReason(input.reason, input.pkg);
  return {
    type: 'note',
    ts: input.ts,
    pkg: input.pkg,
    reason,
    detail: 'reason recorded for existing pin',
  };
}

/**
 * The reason lint rule: flag every pin lacking a reason.
 *
 * A package is "unexplained" when the ledger shows it has a current version
 * but no reason has ever been recorded for it. Reasons that are present but
 * shorter than `minLength` are additionally flagged as weak (unless
 * `ignoreWeak` is set).
 */
export function lintReasons(
  ledger: Ledger,
  options: LintReasonsOptions = {},
): LintReasonsResult {
  const minLength = options.minLength ?? 8;
  const findings: ReasonFinding[] = [];

  for (const state of ledger.index().values()) {
    if (!state.pinned) continue; // never pinned in the ledger

    if (state.reason === null) {
      findings.push({
        kind: 'missing-reason',
        pkg: state.pkg,
        version: state.currentVersion,
        message: `pin ${state.pkg}@${state.currentVersion} has no reason — run 'depledger pin add ${state.pkg} --reason "..."' to explain it`,
      });
      continue;
    }

    if (!options.ignoreWeak && state.reason.length < minLength) {
      findings.push({
        kind: 'weak-reason',
        pkg: state.pkg,
        version: state.currentVersion,
        reason: state.reason,
        message: `pin ${state.pkg}@${state.currentVersion} has a weak reason (${JSON.stringify(state.reason)}, ${state.reason.length} chars < ${minLength}) — explain why this pin exists`,
      });
    }
  }

  return {
    findings,
    hasUnexplainedPins: findings.some((f) => f.kind === 'missing-reason'),
  };
}

/**
 * Convenience: lint a ledger given as JSONL text.
 */
export function lintReasonsJSONL(
  text: string,
  options: LintReasonsOptions = {},
): LintReasonsResult {
  return lintReasons(Ledger.fromJSONL(text), options);
}