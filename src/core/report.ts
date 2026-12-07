/**
 * Report rendering: turns the ledger into a human-readable table of pins,
 * reasons, pin age, CVEs and risk band — in both Markdown and HTML.
 *
 * The report is a pure function of (ledger, facts): it never touches the
 * filesystem or the network. Callers supply advisory lookups, latest-version
 * lookups and test-coverage facts via callbacks, so the same renderer works
 * offline (fixtures), from a cache, or from a live data source.
 *
 * Pure module: no DOM, no editor APIs, no filesystem access.
 */

import {
  Ledger,
  type LedgerEvent,
  type PackageState,
} from './ledger.js';
import {
  scoreRisk,
  type RiskAssessment,
  type RiskBand,
  type RiskBands,
  type RiskWeights,
} from './risk.js';
import type { Advisory, Severity } from './adapters.js';

export { Ledger };

const MS_PER_DAY = 86_400_000;

/**
 * Age of a pin in whole days: floor of (now - pinnedAt) in days, clamped at 0.
 */
export function ageDays(pinnedAt: string, now: string): number {
  const delta = Date.parse(now) - Date.parse(pinnedAt);
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  return Math.floor(delta / MS_PER_DAY);
}

/**
 * Timestamp of the event that established the package's current version:
 * the latest pin/bump/rollback event carrying a version. Returns null when
 * the ledger never pinned the package with a version.
 */
export function lastPinTs(events: readonly LedgerEvent[]): string | null {
  let ts: string | null = null;
  for (const event of events) {
    const versionBearing =
      event.type === 'pin' ||
      event.type === 'bump' ||
      event.type === 'rollback' ||
      event.from !== undefined;
    if (versionBearing) {
      ts = event.ts;
    }
  }
  return ts;
}

/** One row of the report: everything the table shows about one package. */
export interface ReportRow {
  readonly pkg: string;
  /** Currently pinned version, or null when the ledger has no version. */
  readonly version: string | null;
  /** Reason attached to the pin, or null when unexplained. */
  readonly reason: string | null;
  /** Age of the current pin in days, or null when the pin date is unknown. */
  readonly ageDays: number | null;
  /** Advisories affecting the current pin. */
  readonly advisories: readonly Advisory[];
  /** Worst advisory severity, or null when there are no advisories. */
  readonly worstSeverity: Severity | null;
  /** Risk assessment for the current pin (bump distance to latest, if known). */
  readonly risk: RiskAssessment;
}

/** Facts the report needs beyond the ledger itself. */
export interface ReportFacts {
  /** ISO-8601 "now" used to compute pin age (required: reports must be reproducible). */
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

const SEVERITY_ORDER: readonly Severity[] = [
  'unknown',
  'low',
  'moderate',
  'high',
  'critical',
];

/** Worst severity in a list of advisories, or null when the list is empty. */
export function worstSeverity(
  advisories: readonly Advisory[],
): Severity | null {
  let worst: Severity | null = null;
  for (const advisory of advisories) {
    if (
      worst === null ||
      SEVERITY_ORDER.indexOf(advisory.severity) >
        SEVERITY_ORDER.indexOf(worst)
    ) {
      worst = advisory.severity;
    }
  }
  return worst;
}

/**
 * Build the report rows for every pinned package in the ledger, sorted by
 * package name. Pure: all external facts arrive via `ReportFacts` callbacks.
 */
export function buildReportRows(
  ledger: Ledger,
  facts: ReportFacts,
): ReportRow[] {
  const rows: ReportRow[] = [];
  const states: PackageState[] = [...ledger.index().values()].sort((a, b) =>
    a.pkg.localeCompare(b.pkg),
  );

  for (const state of states) {
    if (!state.pinned || state.currentVersion === null) continue;

    const pinnedAt = lastPinTs(state.events);
    const age = pinnedAt === null ? null : ageDays(pinnedAt, facts.now);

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
        pinAgeDays: age ?? 0,
        coveredByTests: facts.coveredByTests?.(state.pkg) ?? false,
      },
      {
        ...(facts.weights !== undefined ? { weights: facts.weights } : {}),
        ...(facts.bands !== undefined ? { bands: facts.bands } : {}),
      },
    );

    rows.push({
      pkg: state.pkg,
      version: state.currentVersion,
      reason: state.reason,
      ageDays: age,
      advisories,
      worstSeverity: worstSeverity(advisories),
      risk,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

/** Escape a cell for Markdown tables (pipes and newlines). */
function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function mdAge(row: ReportRow): string {
  return row.ageDays === null ? '—' : `${row.ageDays}d`;
}

function mdCves(row: ReportRow): string {
  if (row.advisories.length === 0) return '0';
  const worst = row.worstSeverity ?? 'unknown';
  return `${row.advisories.length} (${worst})`;
}

function mdReason(row: ReportRow): string {
  return row.reason === null ? '_unexplained_' : mdCell(row.reason);
}

/** Options for `renderMarkdown`. */
export interface RenderOptions {
  /** Report title (default: "DepLedger report"). */
  readonly title?: string;
  /** ISO-8601 timestamp shown in the header (default: facts.now). */
  readonly generatedAt?: string;
}

/**
 * Render the report as a Markdown document: a title, a generated-at line and
 * one table with package, version, reason, age, CVEs and risk band.
 */
export function renderMarkdown(
  rows: readonly ReportRow[],
  options: RenderOptions & { generatedAt?: string } = {},
): string {
  const title = options.title ?? 'DepLedger report';
  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`| Package | Version | Reason | Age | CVEs | Risk |`);
  lines.push(`| --- | --- | --- | --- | --- | --- |`);
  for (const row of rows) {
    lines.push(
      `| ${mdCell(row.pkg)} | ${row.version ?? '—'} | ${mdReason(row)} | ${mdAge(row)} | ${mdCves(row)} | ${row.risk.band} (${row.risk.score}) |`,
    );
  }
  if (rows.length === 0) {
    lines.push('| _no pinned packages_ |  |  |  |  |  |');
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// HTML rendering
// ---------------------------------------------------------------------------

/** Escape text for use in HTML text nodes and attribute values. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** CSS class suffix per risk band (used for row styling). */
const BAND_CLASS: Record<RiskBand, string> = {
  low: 'band-low',
  moderate: 'band-moderate',
  high: 'band-high',
  critical: 'band-critical',
};

function htmlAge(row: ReportRow): string {
  return row.ageDays === null ? '—' : `${row.ageDays}d`;
}

function htmlCves(row: ReportRow): string {
  if (row.advisories.length === 0) return '0';
  const worst = row.worstSeverity ?? 'unknown';
  return `${row.advisories.length} (${escapeHtml(worst)})`;
}

function htmlReason(row: ReportRow): string {
  return row.reason === null
    ? '<em>unexplained</em>'
    : escapeHtml(row.reason);
}

/**
 * Render the report as a standalone HTML document: a minimal page with an
 * inline stylesheet and one table with package, version, reason, age, CVEs
 * and risk band. No scripts, no external assets — safe to open locally.
 */
export function renderHtml(
  rows: readonly ReportRow[],
  options: RenderOptions = {},
): string {
  const title = options.title ?? 'DepLedger report';
  const bodyRows = rows
    .map(
      (row) => `      <tr class="${BAND_CLASS[row.risk.band]}">
        <td>${escapeHtml(row.pkg)}</td>
        <td>${row.version === null ? '—' : escapeHtml(row.version)}</td>
        <td>${htmlReason(row)}</td>
        <td>${htmlAge(row)}</td>
        <td>${htmlCves(row)}</td>
        <td>${row.risk.band} (${row.risk.score})</td>
      </tr>`,
    )
    .join('\n');

  const table =
    rows.length === 0
      ? '      <tr><td colspan="6"><em>no pinned packages</em></td></tr>'
      : bodyRows;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem; color: #1a1a2e; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #ccc; padding: 0.4rem 0.6rem; text-align: left; }
    th { background: #16213e; color: #fff; }
    .band-low { background: #f0fff4; }
    .band-moderate { background: #fffbe6; }
    .band-high { background: #fff3e0; }
    .band-critical { background: #fdecea; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <table>
    <thead>
      <tr><th>Package</th><th>Version</th><th>Reason</th><th>Age</th><th>CVEs</th><th>Risk</th></tr>
    </thead>
    <tbody>
${table}
    </tbody>
  </table>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Combined entry point
// ---------------------------------------------------------------------------

/** A fully rendered report: rows plus both renderings. */
export interface RenderedReport {
  readonly rows: readonly ReportRow[];
  readonly markdown: string;
  readonly html: string;
}

/**
 * Build the report rows and render them as Markdown and HTML in one call.
 * This is what the CLI `report` command uses.
 */
export function renderReport(
  ledger: Ledger,
  facts: ReportFacts,
  options: RenderOptions = {},
): RenderedReport {
  const rows = buildReportRows(ledger, facts);
  return {
    rows,
    markdown: renderMarkdown(rows, options),
    html: renderHtml(rows, options),
  };
}