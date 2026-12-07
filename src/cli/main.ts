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