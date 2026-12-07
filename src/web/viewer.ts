/**
 * DepLedger read-only local viewer.
 *
 * A `node:http` server that renders ledger history, risk bands and
 * changelog diffs straight from the JSONL store. Zero cloud, zero build
 * step: the page is server-rendered HTML with inline CSS and no scripts.
 *
 * The HTTP shell is thin: all data shaping happens in `buildViewerModel`,
 * a pure function over the ledger plus injected fact callbacks (advisories,
 * latest versions, changelog text), so the viewer reuses the same core
 * modules (Ledger, risk scorer, changelog diff engine) as the CLI.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import {
  Ledger,
  type LedgerEvent,
} from '../core/ledger.js';
import {
  type RiskAssessment,
  type RiskBand,
} from '../core/risk.js';
import {
  diffChangelog,
  parseChangelog,
  type ChangelogDiff,
} from '../core/changelog.js';
import {
  buildReportRows,
  escapeHtml,
  type ReportRow,
} from '../core/report.js';
import type { Advisory } from '../core/adapters.js';

/** Default port for the local viewer. */
export const DEFAULT_VIEWER_PORT = 4310;

/** Default host: loopback only — the viewer never exposes the ledger. */
export const DEFAULT_VIEWER_HOST = '127.0.0.1';

/** Viewer identity string (used in titles and status output). */
export const VIEWER_NAME = 'depledger-viewer';

// ---------------------------------------------------------------------------
// Facts and model
// ---------------------------------------------------------------------------

/** Facts the viewer needs beyond the ledger itself (all injectable). */
export interface ViewerFacts {
  /** ISO-8601 "now" used for pin ages (required: rendering is reproducible). */
  readonly now: string;
  /** Advisories affecting one pinned version (default: none). */
  readonly advisoriesFor?: (pkg: string, version: string) => readonly Advisory[];
  /** Latest known version of a package, for bump-distance risk (default: unknown). */
  readonly latestFor?: (pkg: string) => string | null;
  /** Whether a package is covered by the project's test suite (default: false). */
  readonly coveredByTests?: (pkg: string) => boolean;
  /** Raw CHANGELOG markdown for a package (default: none). */
  readonly changelogFor?: (pkg: string) => string | null;
}

/** One package as shown in the viewer: report row + risk + changelog diff. */
export interface ViewerPackage {
  readonly pkg: string;
  readonly row: ReportRow;
  readonly risk: RiskAssessment;
  /** Changelog diff from the current pin to the latest known version, if any. */
  readonly changelog: ChangelogDiff | null;
}

/** The complete read-only view model rendered by the server. */
export interface ViewerModel {
  readonly now: string;
  readonly packages: readonly ViewerPackage[];
  readonly events: readonly LedgerEvent[];
  readonly corrupt: readonly { line: number; error: string }[];
  readonly unexplainedPins: readonly string[];
}

/**
 * Build the viewer model: report rows with risk bands, changelog diffs
 * between the current pin and the latest known version, the full event
 * history and the unexplained-pin list. Pure: all facts arrive via callbacks.
 */
export function buildViewerModel(
  ledger: Ledger,
  facts: ViewerFacts,
): ViewerModel {
  const rows = buildReportRows(ledger, facts);
  const packages: ViewerPackage[] = rows.map((row) => {
    const latest = facts.latestFor?.(row.pkg) ?? null;
    let changelog: ChangelogDiff | null = null;
    if (
      row.version !== null &&
      latest !== null &&
      latest !== row.version &&
      facts.changelogFor !== undefined
    ) {
      const text = facts.changelogFor(row.pkg);
      if (text !== null) {
        changelog = diffChangelog(parseChangelog(text), row.version, latest);
      }
    }
    return { pkg: row.pkg, row, risk: row.risk, changelog };
  });

  return {
    now: facts.now,
    packages,
    events: ledger.all(),
    corrupt: [],
    unexplainedPins: ledger.unexplainedPins(),
  };
}

// ---------------------------------------------------------------------------
// HTML rendering
// ---------------------------------------------------------------------------

const BAND_CLASS: Record<RiskBand, string> = {
  low: 'band-low',
  moderate: 'band-moderate',
  high: 'band-high',
  critical: 'band-critical',
};

const EVENT_CLASS: Record<string, string> = {
  pin: 'ev-pin',
  bump: 'ev-bump',
  reject: 'ev-reject',
  rollback: 'ev-rollback',
  note: 'ev-note',
};

function fmtAge(days: number | null): string {
  return days === null ? '—' : `${days}d`;
}

function renderPackages(model: ViewerModel): string {
  if (model.packages.length === 0) {
    return '    <p><em>No pinned packages in the ledger yet.</em></p>\n';
  }
  const sections = model.packages.map((p) => {
    const { row, risk, changelog } = p;
    const advisories =
      row.advisories.length === 0
        ? '<li><em>no advisories</em></li>'
        : row.advisories
            .map(
              (a) =>
                `<li><strong>${escapeHtml(a.id)}</strong> (${escapeHtml(a.severity)}) — ${escapeHtml(a.summary)}</li>`,
            )
            .join('\n            ');
    const changelogBlock =
      changelog === null
        ? ''
        : `
      <div class="changelog">
        <h4>Changelog diff ${escapeHtml(changelog.from)} → ${escapeHtml(changelog.to)}</h4>
        <p class="summary">${escapeHtml(changelog.summary)}</p>
        ${
          changelog.breaking.length > 0
            ? `<h5>Breaking</h5><ul>${changelog.breaking.map((t) => `<li>${escapeHtml(t)}</li>`).join('\n')}</ul>`
            : ''
        }
        ${
          changelog.security.length > 0
            ? `<h5>Security</h5><ul>${changelog.security.map((t) => `<li>${escapeHtml(t)}</li>`).join('\n')}</ul>`
            : ''
        }
      </div>`;
    return `    <section class="package ${BAND_CLASS[risk.band]}">
      <h3>${escapeHtml(row.pkg)} <span class="version">${row.version === null ? '—' : escapeHtml(row.version)}</span></h3>
      <dl>
        <dt>Reason</dt><dd>${row.reason === null ? '<em class="unexplained">unexplained</em>' : escapeHtml(row.reason)}</dd>
        <dt>Pin age</dt><dd>${fmtAge(row.ageDays)}</dd>
        <dt>Risk band</dt><dd><span class="band ${BAND_CLASS[risk.band]}">${risk.band}</span> (${risk.score})</dd>
        <dt>Rationale</dt><dd>${escapeHtml(risk.rationale)}</dd>
        <dt>Advisories</dt><dd><ul>
            ${advisories}
          </ul></dd>
      </dl>${changelogBlock}
    </section>`;
  });
  return sections.join('\n') + '\n';
}

function renderEvents(model: ViewerModel): string {
  if (model.events.length === 0) {
    return '    <p><em>No events in the ledger yet.</em></p>\n';
  }
  const rows = model.events.map((event, i) => {
    const detail =
      event.type === 'bump' || event.type === 'rollback'
        ? `${event.from ?? '—'} → ${event.to ?? '—'}`
        : event.type === 'reject'
          ? `rejected ${event.to ?? '—'}`
          : event.version !== undefined
            ? `@${event.version}`
            : '';
    const extra =
      event.reason !== undefined
        ? ` — ${escapeHtml(event.reason)}`
        : event.detail !== undefined
          ? ` — ${escapeHtml(event.detail)}`
          : '';
    return `      <tr class="${EVENT_CLASS[event.type] ?? ''}">
        <td>${i + 1}</td>
        <td>${escapeHtml(event.ts)}</td>
        <td><span class="ev ${EVENT_CLASS[event.type] ?? ''}">${escapeHtml(event.type)}</span></td>
        <td>${escapeHtml(event.pkg)}</td>
        <td>${escapeHtml(detail)}${extra}</td>
      </tr>`;
  });
  return rows.join('\n') + '\n';
}

/**
 * Render the complete viewer page as a standalone HTML document: risk bands
 * per package with advisories and changelog diffs, plus the full ledger
 * event history. No scripts, no external assets — safe to open locally.
 */
export function renderViewerHtml(model: ViewerModel): string {
  const unexplained =
    model.unexplainedPins.length === 0
      ? '<p class="ok">All pins carry a reason.</p>'
      : `<p class="warn">Unexplained pins: ${model.unexplainedPins.map(escapeHtml).join(', ')}</p>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>DepLedger — local dependency ledger</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem; color: #1a1a2e; max-width: 60rem; }
    h1 { border-bottom: 2px solid #16213e; padding-bottom: 0.3rem; }
    h3 .version { color: #555; font-weight: normal; }
    section.package { border: 1px solid #ddd; border-radius: 6px; padding: 0.5rem 1rem; margin-bottom: 1rem; }
    dl { display: grid; grid-template-columns: 8rem 1fr; gap: 0.2rem 0.8rem; margin: 0.4rem 0; }
    dt { font-weight: 600; color: #16213e; }
    dd { margin: 0; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #ccc; padding: 0.3rem 0.5rem; text-align: left; }
    th { background: #16213e; color: #fff; }
    .band-low { background: #f0fff4; }
    .band-moderate { background: #fffbe6; }
    .band-high { background: #fff3e0; }
    .band-critical { background: #fdecea; }
    .band { padding: 0 0.4rem; border-radius: 4px; }
    .ev-pin { color: #1b5e20; }
    .ev-bump { color: #0d47a1; }
    .ev-reject { color: #b71c1c; }
    .ev-rollback { color: #e65100; }
    .ev-note { color: #555; }
    .changelog { border-top: 1px dashed #ccc; margin-top: 0.5rem; padding-top: 0.3rem; }
    .changelog .summary { color: #333; font-style: italic; }
    .unexplained { color: #b71c1c; }
    .ok { color: #1b5e20; }
    .warn { color: #b71c1c; font-weight: 600; }
    footer { margin-top: 2rem; color: #777; font-size: 0.85rem; }
  </style>
</head>
<body>
  <h1>DepLedger</h1>
  <p>Read-only local view of the dependency ledger, generated ${escapeHtml(model.now)}. ${unexplained}</p>
  <h2>Risk bands</h2>
${renderPackages(model)}
  <h2>Ledger history</h2>
  <table>
    <thead>
      <tr><th>#</th><th>Timestamp</th><th>Event</th><th>Package</th><th>Detail</th></tr>
    </thead>
    <tbody>
${renderEvents(model)}    </tbody>
  </table>
  <footer>${VIEWER_NAME} — local-first, zero cloud, zero build step.</footer>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

/** Options for `startViewerServer`. */
export interface ViewerServerOptions {
  /** Path to the JSONL ledger file. */
  readonly ledgerPath: string;
  /** Port to listen on (default: ${DEFAULT_VIEWER_PORT}). */
  readonly port?: number;
  /** Host to bind (default: loopback only). */
  readonly host?: string;
  /** Facts for risk bands and changelog diffs (default: ledger only). */
  readonly facts?: ViewerFacts;
  /** ISO-8601 "now" override (default: current time at request). */
  readonly now?: string;
}

/** A running viewer server: the underlying http.Server plus its address. */
export interface ViewerServer {
  readonly server: Server;
  /** The port the server is actually listening on. */
  readonly port: number;
  /** Stop the server; resolves once it is closed. */
  close(): Promise<void>;
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * Start the read-only viewer server. The ledger is re-read from disk on
 * every request, so the page reflects appends made after the server started.
 */
export async function startViewerServer(
  options: ViewerServerOptions,
): Promise<ViewerServer> {
  const port = options.port ?? DEFAULT_VIEWER_PORT;
  const host = options.host ?? DEFAULT_VIEWER_HOST;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendHtml(res, 405, '<h1>405</h1><p>The viewer is read-only.</p>');
        return;
      }
      if (url.pathname !== '/' && url.pathname !== '/index.html') {
        sendHtml(res, 404, '<h1>404</h1><p>Not found. The viewer serves one page.</p>');
        return;
      }
      try {
        let text = '';
        try {
          text = await readFile(options.ledgerPath, 'utf8');
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') throw err;
        }
        // Corrupt lines are skipped so the viewer always renders something.
        const ledger = Ledger.fromJSONL(text, { onCorrupt: 'skip' });
        const now = options.now ?? new Date().toISOString();
        const model = buildViewerModel(ledger, {
          now,
          ...(options.facts ?? {}),
        });
        sendHtml(res, 200, renderViewerHtml(model));
      } catch (err) {
        sendHtml(
          res,
          500,
          `<h1>500</h1><p>${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`,
        );
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address !== null ? address.port : port;

  return {
    server,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/** One-line status string, used by the CLI and tests. */
export function viewerStatus(port: number, host: string): string {
  return `${VIEWER_NAME}: serving http://${host}:${port} (read-only)`;
}