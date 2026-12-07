#!/usr/bin/env node
/**
 * DepLedger CLI entry point.
 *
 * Thin shell over the pure core library in `src/core`. Commands are
 * implemented incrementally; step 7 adds reason capture:
 *
 *   depledger pin add <pkg> --version <ver> --reason "..."
 *   depledger pin lint [--min-length N]
 *
 * Every command supports `--json` for scriptable output (editors, CI,
 * plugin hosts).
 */

import { Command } from 'commander';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  Ledger,
  ReasonError,
  assertValidReason,
  lintReasons,
  recordPin,
  type LedgerEvent,
  type ReasonFinding,
} from '../core/reasons.js';
import { renderReport } from '../core/report.js';
import {
  PlanError,
  buildPlan,
  parsePlan,
  serializePlan,
  verifyPlanDigest,
} from '../core/planner.js';
import { diffChangelog, parseChangelog } from '../core/changelog.js';
import type { ChangelogDiff } from '../core/changelog.js';
import {
  ApplyError,
  applyPlan,
  installCommandForPlan,
  type CommandResult,
  type CommandRunner,
} from '../core/apply.js';
import {
  AUDIT_EXIT,
  formatAudit,
  parseAuditPolicy,
  runAudit,
  type AuditPolicy,
} from '../core/audit.js';
import { OfflineDataSource } from '../core/adapters.js';
import { spawn } from 'node:child_process';

/** Default ledger location relative to the working directory. */
export const DEFAULT_LEDGER_PATH = join('.depledger', 'ledger.jsonl');

/** Load a ledger from disk, tolerating a missing file (empty ledger). */
export async function loadLedger(path: string): Promise<Ledger> {
  let text = '';
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  return Ledger.fromJSONL(text);
}

/** Append one event to the ledger file on disk (append-only). */
export async function appendEvent(
  path: string,
  event: LedgerEvent,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const existing = await loadLedger(path);
  existing.add(event);
  await writeFile(path, existing.toJSONL(), 'utf8');
}

function nowIso(): string {
  return new Date().toISOString();
}

interface GlobalOpts {
  ledger: string;
  json: boolean;
}

function globalOpts(cmd: Command): GlobalOpts {
  const opts = cmd.optsWithGlobals() as { ledger?: string; json?: boolean };
  return {
    ledger: opts.ledger ?? DEFAULT_LEDGER_PATH,
    json: opts.json ?? false,
  };
}

/** Run a shell command via the system shell; resolves with its result. */
const shellRunner: CommandRunner = (command) =>
  new Promise<CommandResult>((resolve) => {
    const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => {
      resolve({ command, exitCode: code ?? 1, stdout, stderr });
    });
    child.on('error', (err) => {
      resolve({ command, exitCode: 1, stdout, stderr: String(err) });
    });
  });

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('depledger')
    .description('Local-first dependency ledger: why every pin exists')
    .option('--json', 'emit newline-delimited JSON events (scriptable output)')
    .option(
      '--ledger <path>',
      `path to the JSONL ledger (default: ${DEFAULT_LEDGER_PATH})`,
    );

  const pin = program.command('pin').description('manage pins and their reasons');

  pin
    .command('add <pkg>')
    .description('record a pin with its reason (reason is required)')
    .requiredOption('--pin-version <ver>', 'version being pinned')
    .requiredOption('--reason <text>', 'why this pin exists')
    .option('--ecosystem <name>', 'ecosystem of the package (e.g. npm, pypi)')
    .option('--ts <iso>', 'override the event timestamp (ISO-8601)')
    .action(async (pkg: string, _opts: unknown, cmd: Command) => {
      const g = globalOpts(cmd);
      const opts = cmd.opts() as {
        pinVersion: string;
        reason: string;
        ecosystem?: string;
        ts?: string;
      };
      try {
        // Validate the reason first so a bad reason never touches the ledger.
        assertValidReason(opts.reason, pkg);
        const event = recordPin({
          pkg,
          version: opts.pinVersion,
          reason: opts.reason,
          ts: opts.ts ?? nowIso(),
          ...(opts.ecosystem !== undefined
            ? { ecosystem: opts.ecosystem }
            : {}),
        });
        await appendEvent(g.ledger, event);
        if (g.json) {
          process.stdout.write(`${JSON.stringify(event)}\n`);
        } else {
          console.log(
            `Pinned ${pkg}@${opts.pinVersion} with reason: ${event.reason}`,
          );
        }
      } catch (err) {
        if (err instanceof ReasonError) {
          fail(g, err.message);
          return;
        }
        throw err;
      }
    });

  pin
    .command('lint')
    .description('flag every pin lacking a reason (exit 1 when unexplained pins exist)')
    .option('--min-length <n>', 'minimum meaningful reason length', '8')
    .action(async (_opts: unknown, cmd: Command) => {
      const g = globalOpts(cmd);
      const opts = cmd.opts() as { minLength: string };
      const minLength = Number.parseInt(opts.minLength, 10);
      const ledger = await loadLedger(g.ledger);
      const result = lintReasons(ledger, {
        minLength: Number.isNaN(minLength) ? 8 : minLength,
      });
      if (g.json) {
        for (const finding of result.findings) {
          process.stdout.write(`${JSON.stringify(finding)}\n`);
        }
      } else if (result.findings.length === 0) {
        console.log('All pins carry a reason.');
      } else {
        for (const finding of result.findings) {
          console.log(`${finding.kind}: ${finding.message}`);
        }
      }
      process.exitCode = result.hasUnexplainedPins ? 1 : 0;
    });

  const bump = program
    .command('bump')
    .description('plan (and later apply) a version bump for a pinned package');

  bump
    .command('plan <pkg>')
    .description('write a dry-run plan file with diff, risk, changelog summary and rollback command')
    .requiredOption('--to <ver>', 'target version')
    .requiredOption('--out <path>', 'path to write the plan file (JSON)')
    .option('--now <iso>', 'ISO-8601 timestamp recorded as the plan creation time')
    .option('--ecosystem <name>', 'ecosystem of the package (default: npm)')
    .option('--verify <cmd>', 'shell command that verifies the bump (e.g. "npm test")')
    .option('--rollback <cmd>', 'shell command that reverts the bump')
    .option(
      '--changelog <path>',
      'path to a CHANGELOG markdown file used for the changelog summary',
    )
    .action(async (pkg: string, _opts: unknown, cmd: Command) => {
      const g = globalOpts(cmd);
      const o = cmd.opts() as {
        to: string;
        out: string;
        now?: string;
        ecosystem?: string;
        verify?: string;
        rollback?: string;
        changelog?: string;
      };
      try {
        const ledger = await loadLedger(g.ledger);
        const now = o.now ?? nowIso();

        let changelog: ChangelogDiff | null = null;
        if (o.changelog !== undefined) {
          const text = await readFile(o.changelog, 'utf8');
          const state = ledger.index().get(pkg);
          const from = state?.currentVersion;
          if (from !== undefined && from !== null) {
            changelog = diffChangelog(parseChangelog(text), from, o.to);
          }
        }

        const plan = buildPlan(ledger, {
          pkg,
          to: o.to,
          now,
          ...(o.ecosystem !== undefined ? { ecosystem: o.ecosystem } : {}),
          ...(o.verify !== undefined ? { verifyCommand: o.verify } : {}),
          ...(o.rollback !== undefined ? { rollbackCommand: o.rollback } : {}),
          changelog,
        });

        await mkdir(dirname(o.out), { recursive: true });
        await writeFile(o.out, serializePlan(plan), 'utf8');

        if (g.json) {
          process.stdout.write(`${JSON.stringify(plan)}\n`);
        } else {
          console.log(
            `Plan ${plan.planDigest}: ${pkg} ${plan.diff.from} -> ${plan.diff.to} (${plan.diff.bump} bump), risk ${plan.risk.band} (${plan.risk.score})`,
          );
          console.log(`Plan written to ${o.out}`);
          console.log(`Rollback: ${plan.rollbackCommand}`);
        }
      } catch (err) {
        if (err instanceof PlanError) {
          fail(g, err.message);
          return;
        }
        throw err;
      }
    });

  bump
    .command('show <plan-file>')
    .description('verify and print an existing plan file (digest check included)')
    .action(async (planFile: string, _opts: unknown, cmd: Command) => {
      const g = globalOpts(cmd);
      try {
        const text = await readFile(planFile, 'utf8');
        const plan = parsePlan(text);
        const intact = verifyPlanDigest(plan);
        if (g.json) {
          process.stdout.write(
            `${JSON.stringify({ ...plan, digestIntact: intact })}\n`,
          );
        } else {
          console.log(
            `Plan ${plan.planDigest}: ${plan.diff.pkg} ${plan.diff.from} -> ${plan.diff.to}, risk ${plan.risk.band} (${plan.risk.score}), digest ${intact ? 'OK' : 'MISMATCH'}`,
          );
        }
        if (!intact) {
          process.exitCode = 1;
        }
      } catch (err) {
        if (err instanceof PlanError) {
          fail(g, err.message);
          return;
        }
        throw err;
      }
    });

  bump
    .command('apply <pkg>')
    .description('two-phase apply: requires a matching plan digest, runs install + verify, auto-restores on failure')
    .requiredOption('--plan <path>', 'path to the plan file produced by "bump plan"')
    .option('--apply', 'actually apply (without this flag the command is a dry-run and never mutates)')
    .option('--plan-digest <digest>', 'expected plan digest; must match the plan file')
    .option('--manifest <path>', 'path to the manifest file (default: package.json)')
    .option('--install <cmd>', 'install command (default: derived from the plan)')
    .option('--verify <cmd>', 'verify/test command (default: the plan verify command)')
    .option('--dry-run', 'print what would happen without mutating anything')
    .action(async (pkg: string, _opts: unknown, cmd: Command) => {
      const g = globalOpts(cmd);
      const o = cmd.opts() as {
        plan: string;
        apply?: boolean;
        planDigest?: string;
        manifest?: string;
        install?: string;
        verify?: string;
        dryRun?: boolean;
      };
      try {
        const planText = await readFile(o.plan, 'utf8');
        const manifestPath = o.manifest ?? 'package.json';
        let manifestText = '';
        try {
          manifestText = await readFile(manifestPath, 'utf8');
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') throw err;
        }
        let ledgerText = '';
        try {
          ledgerText = await readFile(g.ledger, 'utf8');
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') throw err;
        }

        // Parse + digest gate happens even in dry-run so a bad plan is caught.
        const outcome = await applyPlan({
          planText,
          ...(o.planDigest !== undefined
            ? { expectedDigest: o.planDigest }
            : {}),
          manifestText,
          ledgerText,
          installCommand:
            o.install ??
            installCommandForPlan(parsePlan(planText)),
          verifyCommand: o.verify ?? null,
          now: nowIso(),
          run: shellRunner,
        });

        const mutate = o.apply === true && o.dryRun !== true;
        if (mutate) {
          // Write the outcome ledger either way: on success it carries the
          // bump event, on failure it carries the rollback event that
          // documents the auto-restore.
          await writeFile(g.ledger, outcome.ledgerText, 'utf8');
        }

        if (g.json) {
          process.stdout.write(
            `${JSON.stringify({
              type: 'apply',
              pkg,
              applied: outcome.applied,
              mutated: mutate && outcome.applied,
              planDigest: outcome.plan.planDigest,
              failure: outcome.failure,
              commands: outcome.commands.map((c) => ({
                command: c.command,
                exitCode: c.exitCode,
              })),
              events: outcome.events,
            })}\n`,
          );
        } else if (outcome.applied) {
          console.log(
            `Applied ${pkg} ${outcome.plan.diff.from} -> ${outcome.plan.diff.to} (plan ${outcome.plan.planDigest})`,
          );
          if (!mutate) {
            console.log('Dry-run: ledger not mutated (pass --apply to write).');
          }
        } else {
          console.error(`apply failed: ${outcome.failure ?? 'unknown failure'}`);
          console.error('Manifest and ledger were restored from the snapshot.');
        }
        if (!outcome.applied) {
          process.exitCode = 1;
        }
      } catch (err) {
        if (err instanceof ApplyError || err instanceof PlanError) {
          fail(g, err.message);
          return;
        }
        throw err;
      }
    });

  program
    .command('audit')
    .description('policy gate: unexplained pins, stale critical CVEs, risk above threshold')
    .option('--ci', 'CI mode: exit with the distinct policy code (2/3/4) instead of 1')
    .option('--policy <path>', 'path to a JSON policy file')
    .option('--critical-cve-max-age <days>', 'critical advisories older than N days are violations')
    .option('--max-risk <score>', 'maximum acceptable risk score (0..100)')
    .option('--min-reason-length <n>', 'minimum meaningful reason length')
    .option('--flag-weak-reasons', 'treat weak reasons as unexplained pins')
    .option('--reasons-only', 'run only the reason rule (no advisory or risk lookups)')
    .option('--offline <path>', 'path to an offline fixture JSON file used for advisories/latest versions')
    .option('--now <iso>', 'ISO-8601 timestamp used as "now" for ages')
    .action(async (opts: unknown, cmd: Command) => {
      const g = globalOpts(cmd);
      const o = opts as {
        ci?: boolean;
        policy?: string;
        criticalCveMaxAge?: string;
        maxRisk?: string;
        minReasonLength?: string;
        flagWeakReasons?: boolean;
        reasonsOnly?: boolean;
        offline?: string;
        now?: string;
      };
      try {
        // Policy: file first, then CLI overrides.
        let policyInput: Partial<AuditPolicy> = {};
        if (o.policy !== undefined) {
          const text = await readFile(o.policy, 'utf8');
          policyInput = parseAuditPolicy(JSON.parse(text));
        }
        if (o.criticalCveMaxAge !== undefined) {
          const days = Number.parseInt(o.criticalCveMaxAge, 10);
          if (Number.isNaN(days)) {
            throw new Error(`--critical-cve-max-age must be a number, got ${JSON.stringify(o.criticalCveMaxAge)}`);
          }
          policyInput = { ...policyInput, criticalCveMaxAgeDays: days };
        }
        if (o.maxRisk !== undefined) {
          const score = Number.parseFloat(o.maxRisk);
          if (Number.isNaN(score)) {
            throw new Error(`--max-risk must be a number, got ${JSON.stringify(o.maxRisk)}`);
          }
          policyInput = { ...policyInput, maxRiskScore: score };
        }
        if (o.minReasonLength !== undefined) {
          const n = Number.parseInt(o.minReasonLength, 10);
          if (Number.isNaN(n)) {
            throw new Error(`--min-reason-length must be a number, got ${JSON.stringify(o.minReasonLength)}`);
          }
          policyInput = { ...policyInput, minReasonLength: n };
        }
        if (o.flagWeakReasons === true) {
          policyInput = { ...policyInput, flagWeakReasons: true };
        }
        if (o.reasonsOnly === true) {
          policyInput = { ...policyInput, reasonsOnly: true };
        }

        const ledger = await loadLedger(g.ledger);
        const now = o.now ?? nowIso();

        // Offline fixture mode: advisories and latest versions come from a
        // committed JSON file — no network.
        let source: OfflineDataSource | null = null;
        if (o.offline !== undefined) {
          const text = await readFile(o.offline, 'utf8');
          source = new OfflineDataSource(JSON.parse(text));
        }

        const result = runAudit(ledger, policyInput, {
          now,
          advisoriesFor: (pkg, version) =>
            source === null ? [] : source.getAdvisoriesSync('npm', pkg, version),
          latestFor: (pkg) =>
            source === null ? null : source.getPackageSync('npm', pkg)?.latest ?? null,
        });

        if (g.json) {
          process.stdout.write(
            `${JSON.stringify({
              type: 'audit',
              clean: result.clean,
              exitCode: result.exitCode,
              policy: result.policy,
              violations: result.violations,
            })}\n`,
          );
        } else {
          for (const line of formatAudit(result)) {
            if (result.clean) console.log(line);
            else console.error(line);
          }
        }

        if (!result.clean) {
          // --ci keeps the distinct policy codes (2/3/4); without it the
          // conventional exit code 1 is used.
          process.exitCode = o.ci === true ? result.exitCode : 1;
        }
      } catch (err) {
        fail(g, err instanceof Error ? err.message : String(err));
        // Usage/IO errors always map to exit 1, even in --ci mode.
        if ((cmd.opts() as { ci?: boolean }).ci === true) {
          process.exitCode = AUDIT_EXIT.usage;
        }
      }
    });

  program
    .command('report')
    .description('render a table of pins, reasons, age, CVEs and risk band')
    .option('--format <fmt>', 'output format: markdown | html | json', 'markdown')
    .option('--out <path>', 'write the report to a file instead of stdout')
    .option('--now <iso>', 'ISO-8601 timestamp used as "now" for pin age')
    .action(async (opts: unknown, cmd: Command) => {
      const g = globalOpts(cmd);
      const o = opts as { format: string; out?: string; now?: string };
      const ledger = await loadLedger(g.ledger);
      const now = o.now ?? nowIso();
      const rendered = renderReport(ledger, { now });

      let text: string;
      switch (o.format) {
        case 'html':
          text = rendered.html;
          break;
        case 'json':
          text = `${rendered.rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
          break;
        case 'markdown':
        default:
          text = rendered.markdown;
          break;
      }

      if (o.out !== undefined) {
        await mkdir(dirname(o.out), { recursive: true });
        await writeFile(o.out, text, 'utf8');
        if (g.json) {
          process.stdout.write(
            `${JSON.stringify({ type: 'report', format: o.format, path: o.out, rows: rendered.rows.length })}\n`,
          );
        } else {
          console.log(`Report written to ${o.out} (${rendered.rows.length} pins)`);
        }
      } else if (g.json) {
        for (const row of rendered.rows) {
          process.stdout.write(`${JSON.stringify(row)}\n`);
        }
      } else {
        process.stdout.write(text);
      }
    });

  return program;
}

/** Report a failure in the active output mode and set a non-zero exit code. */
function fail(g: GlobalOpts, message: string): void {
  if (g.json) {
    process.stdout.write(
      `${JSON.stringify({ type: 'error', message })}\n`,
    );
  } else {
    console.error(`error: ${message}`);
  }
  process.exitCode = 1;
}

/** Re-exported for tests that inspect findings. */
export type { ReasonFinding };

/**
 * Run the CLI. Returns the exit code (0 = success, 1 = failure) instead of
 * calling process.exit, so tests can invoke it in-process.
 */
export async function runCli(
  argv: readonly string[],
): Promise<number> {
  const program = buildProgram();
  program.exitOverride();
  const prevExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await program.parseAsync(argv as string[], { from: 'user' });
  } catch (err) {
    // commander signals help/version via exitOverride; treat as success.
    if (typeof err === 'object' && err !== null && 'exitCode' in err) {
      const code = (err as { exitCode?: number }).exitCode;
      return typeof code === 'number' ? code : 0;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  // Read the exit code the command set, then restore the previous value so
  // repeated in-process invocations do not leak state into each other.
  const result =
    process.exitCode === undefined ? 0 : (process.exitCode as number);
  process.exitCode = prevExitCode;
  return result;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}