#!/usr/bin/env node
/**
 * DepLedger CLI entry point.
 *
 * Thin shell over the pure core library in `src/core`. Subcommands
 * (pin, bump, audit, report, ...) are added in later steps.
 */

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-V')) {
  console.log('depledger 0.1.0');
} else if (args.includes('--help') || args.includes('-h') || args.length === 0) {
  console.log(`depledger — local-first dependency ledger

Usage: depledger <command> [options]

Commands:
  (scaffold)   repository layout is in place; commands arrive in later steps

Options:
  -h, --help      show this help
  -V, --version   show version
`);
} else {
  console.error(`Unknown command: ${args[0]}`);
  console.error('Run "depledger --help" for usage.');
  process.exitCode = 1;
}