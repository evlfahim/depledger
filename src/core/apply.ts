/**
 * Two-phase apply: the second half of the bump workflow.
 *
 * Phase 1 (`depledger bump plan`) writes a digest-stamped plan file and never
 * mutates anything. Phase 2 (`depledger bump apply --plan <file> --apply`)
 * requires a plan whose digest matches the request, then:
 *
 *   1. snapshots the manifest and the ledger file,
 *   2. runs the install command,
 *   3. runs the configured verify (test) command,
 *   4. on success appends a `bump` event carrying the plan digest,
 *   5. on any failure restores the manifest and ledger from the snapshot and
 *      appends a `rollback` event so the history explains the revert.
 *
 * Pure module: no filesystem, no DOM, no editor APIs. The caller supplies the
 * manifest/ledger bytes and a command runner; this module orchestrates,
 * verifies digests and decides what to restore.
 */

import {
  Ledger,
  type LedgerEvent,
} from './ledger.js';
import {
  PlanError,
  parsePlan,
  verifyPlanDigest,
  type BumpPlan,
} from './planner.js';

export { Ledger };

/** Error thrown when an apply cannot proceed (bad digest, mismatch, ...). */
export class ApplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApplyError';
  }
}

/** Outcome of running one shell command. */
export interface CommandResult {
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a shell command and reports its result. */
export type CommandRunner = (
  command: string,
) => Promise<CommandResult>;

/** Everything the applier needs beyond the plan. */
export interface ApplyInput {
  /** The plan file text (parsed and digest-verified). */
  readonly planText: string;
  /**
   * Expected plan digest. When supplied, the plan's digest must equal it —
   * this is the "matching plan digest" gate for `--apply`.
   */
  readonly expectedDigest?: string;
  /** Current manifest bytes (e.g. package.json). Snapshotted before apply. */
  readonly manifestText: string;
  /** Current ledger JSONL bytes. Snapshotted before apply. */
  readonly ledgerText: string;
  /** Install command (e.g. "npm install lodash@4.17.21 --save-exact"). */
  readonly installCommand: string;
  /** Verify/test command; when null/absent the verify phase is skipped. */
  readonly verifyCommand?: string | null;
  /** ISO-8601 timestamp recorded on the resulting ledger events. */
  readonly now: string;
  /** Command runner (defaults to a stub that always succeeds). */
  readonly run?: CommandRunner;
}

/** What the applier decided to do. */
export interface ApplyOutcome {
  /** True when the bump was applied and verified successfully. */
  readonly applied: boolean;
  /** The verified plan that drove the apply. */
  readonly plan: BumpPlan;
  /** Manifest bytes after the apply (restored bytes when rolled back). */
  readonly manifestText: string;
  /** Ledger JSONL bytes after the apply (restored bytes when rolled back). */
  readonly ledgerText: string;
  /** The ledger events appended by this apply (bump on success, rollback on failure). */
  readonly events: readonly LedgerEvent[];
  /** Every command that ran, in order. */
  readonly commands: readonly CommandResult[];
  /** Why the apply failed, when it did. */
  readonly failure: string | null;
}

/** Default runner: a stub that reports success without executing anything. */
export const noopRunner: CommandRunner = async (command) => ({
  command,
  exitCode: 0,
  stdout: '',
  stderr: '',
});

/**
 * Validate that a plan file matches the apply request: intact digest, and —
 * when an expected digest was supplied — an exact match. Throws ApplyError
 * otherwise.
 */
export function assertPlanMatchesRequest(
  plan: BumpPlan,
  expectedDigest?: string,
): void {
  if (!verifyPlanDigest(plan)) {
    throw new ApplyError(
      `plan digest mismatch: the plan file was tampered with or hand-edited (recorded ${plan.planDigest}) — refusing to apply`,
    );
  }
  if (expectedDigest !== undefined && expectedDigest !== plan.planDigest) {
    throw new ApplyError(
      `plan digest mismatch: expected ${expectedDigest} but the plan records ${plan.planDigest} — re-run 'depledger bump plan' or pass the digest from the plan file`,
    );
  }
}

/** Append an event to ledger JSONL text (validated by Ledger.add). */
function appendToLedgerText(ledgerText: string, event: LedgerEvent): string {
  const ledger = Ledger.fromJSONL(ledgerText);
  ledger.add(event);
  return ledger.toJSONL();
}

/**
 * Run the two-phase apply.
 *
 * Throws ApplyError when the plan is invalid or its digest does not match.
 * Command failures do NOT throw: they produce an outcome with
 * `applied: false`, restored manifest/ledger bytes and a `rollback` event
 * appended to the ledger text.
 */
export async function applyPlan(
  input: ApplyInput,
): Promise<ApplyOutcome> {
  let plan: BumpPlan;
  try {
    plan = parsePlan(input.planText);
  } catch (err) {
    throw new ApplyError(
      err instanceof Error ? err.message : `invalid plan file: ${String(err)}`,
    );
  }
  assertPlanMatchesRequest(plan, input.expectedDigest);

  const run = input.run ?? noopRunner;
  const commands: CommandResult[] = [];

  // Phase A: install.
  const install = await run(input.installCommand);
  commands.push(install);
  if (install.exitCode !== 0) {
    return rollbackOutcome(
      input,
      plan,
      commands,
      `install command failed (exit ${install.exitCode}): ${input.installCommand}`,
    );
  }

  // Phase B: verify (when a verify command is configured).
  if (input.verifyCommand !== undefined && input.verifyCommand !== null) {
    const verify = await run(input.verifyCommand);
    commands.push(verify);
    if (verify.exitCode !== 0) {
      return rollbackOutcome(
        input,
        plan,
        commands,
        `verify command failed (exit ${verify.exitCode}): ${input.verifyCommand}`,
      );
    }
  }

  // Success: append the bump event carrying the plan digest.
  const bumpEvent: LedgerEvent = {
    type: 'bump',
    ts: input.now,
    pkg: plan.diff.pkg,
    from: plan.diff.from,
    to: plan.diff.to,
    version: plan.diff.to,
    planDigest: plan.planDigest,
    detail: `risk ${plan.risk.band} (${plan.risk.score})`,
  };
  return {
    applied: true,
    plan,
    manifestText: input.manifestText,
    ledgerText: appendToLedgerText(input.ledgerText, bumpEvent),
    events: [bumpEvent],
    commands,
    failure: null,
  };
}

/**
 * Failure path: restore manifest and ledger from the snapshot (the caller's
 * input bytes are the snapshot — nothing was written to disk by this module)
 * and append a `rollback` event so the ledger explains the revert.
 */
function rollbackOutcome(
  input: ApplyInput,
  plan: BumpPlan,
  commands: readonly CommandResult[],
  failure: string,
): ApplyOutcome {
  const rollbackEvent: LedgerEvent = {
    type: 'rollback',
    ts: input.now,
    pkg: plan.diff.pkg,
    from: plan.diff.to,
    to: plan.diff.from,
    version: plan.diff.from,
    planDigest: plan.planDigest,
    detail: `auto-rollback after failed apply: ${failure}`,
  };
  return {
    applied: false,
    plan,
    manifestText: input.manifestText,
    ledgerText: appendToLedgerText(input.ledgerText, rollbackEvent),
    events: [rollbackEvent],
    commands,
    failure,
  };
}

/**
 * Derive the install command for a plan when the caller did not supply one:
 * the plan's own rollback command shape, but toward the target version.
 */
export function installCommandForPlan(plan: BumpPlan): string {
  const { pkg, ecosystem, to } = plan.diff;
  return ecosystem === 'pypi'
    ? `pip install ${pkg}==${to}`
    : `npm install ${pkg}@${to} --save-exact`;
}

/** Re-export PlanError so callers can catch both uniformly. */
export { PlanError };