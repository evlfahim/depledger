/**
 * DepLedger web viewer entry point.
 *
 * A read-only local viewer of ledger history, risk bands and changelog
 * diffs, served by node:http with zero cloud and zero build step.
 * Implemented in a later step; this file is the placeholder shell.
 */

export const VIEWER_NAME = 'depledger-viewer';

export function viewerStatus(): string {
  return `${VIEWER_NAME}: scaffolded, not yet serving`;
}