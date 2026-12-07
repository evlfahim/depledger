#!/usr/bin/env node
/**
 * DepLedger viewer server entry point.
 *
 * Thin shell over `src/web/viewer.ts`: parses CLI arguments, loads optional
 * offline facts (advisories/latest versions/changelogs from a fixture JSON
 * file) and starts the read-only node:http server.
 *
 * Usage:
 *   depledger-serve [--ledger <path>] [--port <n>] [--host <h>]
 *                   [--offline <fixtures.json>]
 */

import { readFile } from 'node:fs/promises';
import {
  DEFAULT_VIEWER_HOST,
  DEFAULT_VIEWER_PORT,
  startViewerServer,
  viewerStatus,
  type ViewerFacts,
} from './viewer.js';
import type { OfflineFixture } from '../core/adapters.js';

interface ServeOptions {
  ledger: string;
  port: number;
  host: string;
  offline?: string;
}

function parseArgs(argv: readonly string[]): ServeOptions {
  const opts: ServeOptions = {
    ledger: '.depledger/ledger.jsonl',
    port: DEFAULT_VIEWER_PORT,
    host: DEFAULT_VIEWER_HOST,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`missing value for ${String(arg)}`);
      }
      i += 1;
      return value;
    };
    switch (arg) {
      case '--ledger':
        opts.ledger = next();
        break;
      case '--port': {
        const port = Number.parseInt(next(), 10);
        if (Number.isNaN(port) || port <= 0 || port > 65535) {
          throw new Error(`invalid port: ${String(arg)}`);
        }
        opts.port = port;
        break;
      }
      case '--host':
        opts.host = next();
        break;
      case '--offline':
        opts.offline = next();
        break;
      case '--help':
      case '-h':
        console.log(
          'Usage: depledger-serve [--ledger <path>] [--port <n>] [--host <h>] [--offline <fixtures.json>]',
        );
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${String(arg)}`);
    }
  }
  return opts;
}

/**
 * Build viewer facts from an offline fixture file: advisories and latest
 * versions from `packages`/`advisories`, changelog diffs from a `changelogs`
 * map of raw CHANGELOG markdown keyed by package name.
 */
export async function factsFromFixture(
  path: string,
): Promise<ViewerFacts | null> {
  const text = await readFile(path, 'utf8');
  const doc = JSON.parse(text) as OfflineFixture & {
    changelogs?: Record<string, string>;
  };
  const packages = doc.packages ?? {};
  const advisories = doc.advisories ?? {};
  const changelogs = doc.changelogs ?? {};

  const facts: ViewerFacts = {
    now: new Date().toISOString(),
    advisoriesFor: (pkg, version) => advisories[`npm:${pkg.toLowerCase()}@${version}`] ?? [],
    latestFor: (pkg) => packages[`npm:${pkg.toLowerCase()}`]?.latest ?? null,
    changelogFor: (pkg) => changelogs[pkg] ?? null,
  };
  return facts;
}

async function main(argv: readonly string[]): Promise<void> {
  const opts = parseArgs(argv);
  const facts =
    opts.offline !== undefined ? await factsFromFixture(opts.offline) : null;

  const viewer = await startViewerServer({
    ledgerPath: opts.ledger,
    port: opts.port,
    host: opts.host,
    ...(facts !== null ? { facts } : {}),
  });
  console.log(viewerStatus(viewer.port, opts.host));
  console.log(`Ledger: ${opts.ledger}`);
  console.log('Press Ctrl+C to stop.');
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

