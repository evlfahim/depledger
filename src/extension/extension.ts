/**
 * DepLedger VS Code extension.
 *
 * A thin shell over the pure core: it never imports `src/core` directly.
 * Instead it spawns the `depledger` CLI with `--json`, parses the
 * newline-delimited JSON events it emits, and renders them in webview
 * panels. Any other host (JetBrains, Neovim, a CI bot) can speak the same
 * protocol by spawning the same subprocess.
 */

import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** One parsed NDJSON event from the CLI. */
interface NdjsonEvent {
  readonly type?: string;
  readonly [key: string]: unknown;
}

/** Result of one CLI invocation. */
interface CliRun {
  readonly events: readonly NdjsonEvent[];
  readonly exitCode: number;
}

/** Escape a string for safe interpolation into webview HTML. */
function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Minimal shared page chrome for every webview panel. */
function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>${esc(title)}</title>
<style>
  body { font-family: var(--vscode-font-family); padding: 12px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left; }
  .band-low { color: var(--vscode-charts-green, green); }
  .band-moderate { color: var(--vscode-charts-yellow, goldenrod); }
  .band-high, .band-critical { color: var(--vscode-charts-red, crimson); }
  .violation { margin: 6px 0; padding: 6px; border-left: 3px solid var(--vscode-charts-red, crimson); }
</style></head>
<body>${body}</body></html>`;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('DepLedger');
  context.subscriptions.push(output);

  /** Resolve the CLI script path (setting override, else repo dist build). */
  function cliPath(): string {
    const configured = vscode.workspace
      .getConfiguration('depledger')
      .get<string>('cliPath', '');
    if (configured.length > 0) return configured;
    return join(
      context.extensionPath,
      '..',
      '..',
      'dist',
      'src',
      'cli',
      'main.js',
    );
  }

  /** Spawn `node <cli> --json <args>` and collect NDJSON events. */
  function runDepledger(args: readonly string[]): Promise<CliRun> {
    const cwd =
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    return new Promise<CliRun>((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath(), '--json', ...args], {
        cwd,
      });
      const events: NdjsonEvent[] = [];
      let buffer = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.length > 0) {
            try {
              events.push(JSON.parse(line) as NdjsonEvent);
            } catch {
              output.appendLine(`[depledger] unparsed line: ${line}`);
            }
          }
          newline = buffer.indexOf('\n');
        }
      });
      child.stderr.on('data', (chunk: Buffer) =>
        output.append(`[depledger] ${chunk.toString('utf8')}`),
      );
      child.on('error', reject);
      child.on('close', (code) => resolve({ events, exitCode: code ?? 0 }));
    });
  }

  /** Open (or reuse) a webview panel and render HTML into it. */
  function render(
    key: string,
    title: string,
    html: string,
  ): vscode.WebviewPanel {
    const existing = panels.get(key);
    if (existing !== undefined) {
      existing.title = title;
      existing.webview.html = html;
      existing.reveal();
      return existing;
    }
    const panel = vscode.window.createWebviewPanel(
      'depledger',
      title,
      vscode.ViewColumn.Beside,
      { enableScripts: false },
    );
    panel.webview.html = html;
    panels.set(key, panel);
    context.subscriptions.push({ dispose: () => panels.delete(key) });
    return panel;
  }
  const panels = new Map<string, vscode.WebviewPanel>();

  // --- depledger.report ---------------------------------------------------
  context.subscriptions.push(
    vscode.commands.registerCommand('depledger.report', async () => {
      const run = await runDepledger(['report', '--format', 'json']);
      const rows = run.events.filter((e) => e.type === undefined);
      const body =
        rows.length === 0
          ? '<p>No pins in the ledger yet. Run <code>depledger pin add</code> first.</p>'
          : `<table><tr><th>Package</th><th>Version</th><th>Reason</th><th>Age (d)</th><th>CVEs</th><th>Risk</th></tr>${rows
              .map(
                (r) =>
                  `<tr><td>${esc(r.pkg)}</td><td>${esc(r.version)}</td><td>${esc(
                    r.reason,
                  )}</td><td>${esc(r.ageDays)}</td><td>${esc(
                    (r.advisories as readonly unknown[] | undefined)?.length ??
                      0,
                  )}</td><td class="band-${esc(
                    (r.risk as { band?: string } | undefined)?.band ?? 'low',
                  )}">${esc(
                    (r.risk as { band?: string; score?: number } | undefined)
                      ?.band ??
                      '?',
                  )} (${esc(
                    (r.risk as { score?: number } | undefined)?.score ?? '?',
                  )})</td></tr>`,
              )
              .join('')}</table>`;
      render('report', 'DepLedger Report', page('DepLedger Report', body));
    }),
  );

  // --- depledger.audit ----------------------------------------------------
  context.subscriptions.push(
    vscode.commands.registerCommand('depledger.audit', async () => {
      const run = await runDepledger(['audit', '--ci']);
      const audit = run.events.find((e) => e.type === 'audit');
      if (audit === undefined) {
        render(
          'audit',
          'DepLedger Audit',
          page('DepLedger Audit', `<p>Audit failed (exit ${run.exitCode}).</p>`),
        );
        return;
      }
      const violations = (audit.violations ?? []) as readonly {
        kind: string;
        pkg: string;
        message: string;
      }[];
      const body = audit.clean === true
        ? '<p>✅ Audit clean — no policy violations.</p>'
        : `<p>❌ ${violations.length} violation(s):</p>${violations
            .map(
              (v) =>
                `<div class="violation"><strong>${esc(v.kind)}</strong> — ${esc(
                  v.pkg,
                )}<br>${esc(v.message)}</div>`,
            )
            .join('')}`;
      render('audit', 'DepLedger Audit', page('DepLedger Audit', body));
    }),
  );

  // --- depledger.bump -----------------------------------------------------
  context.subscriptions.push(
    vscode.commands.registerCommand('depledger.bump', async () => {
      const pkg = await vscode.window.showInputBox({
        prompt: 'Package to bump',
        placeHolder: 'e.g. lodash',
      });
      if (pkg === undefined || pkg.trim().length === 0) return;
      const to = await vscode.window.showInputBox({
        prompt: `Target version for ${pkg}`,
        placeHolder: 'e.g. 4.17.22',
      });
      if (to === undefined || to.trim().length === 0) return;

      const planFile = join(
        context.globalStorageUri.fsPath,
        `plan-${pkg.replaceAll(/[^a-zA-Z0-9.-]/g, '_')}-${to}.json`,
      );
      const run = await runDepledger([
        'bump',
        'plan',
        pkg,
        '--to',
        to,
        '--out',
        planFile,
      ]);
      const plan = run.events.find((e) => e.type === undefined);
      if (plan === undefined) {
        void vscode.window.showErrorMessage(
          `depledger: could not plan bump for ${pkg} (exit ${run.exitCode})`,
        );
        return;
      }
      const diff = plan.diff as { from: string; to: string; bump: string };
      const risk = plan.risk as { band: string; score: number };
      const body = `<h2>${esc(pkg)}: ${esc(diff.from)} → ${esc(diff.to)} (${esc(
        diff.bump,
      )} bump)</h2>
<p>Risk: <span class="band-${esc(risk.band)}">${esc(risk.band)} (${esc(
        risk.score,
      )})</span></p>
<p>Plan digest: <code>${esc(plan.planDigest)}</code></p>
<p>Rollback: <code>${esc(plan.rollbackCommand)}</code></p>
${
  plan.changelog === null || plan.changelog === undefined
    ? '<p>No changelog summary available.</p>'
    : `<h3>Changelog</h3><p>${esc((plan.changelog as { summary: string }).summary)}</p>`
}
<p><em>Dry-run only — apply with <code>depledger bump apply ${esc(
        pkg,
      )} --plan ${esc(planFile)} --apply</code>.</em></p>`;
      render('bump', `Bump ${pkg}`, page(`Bump ${pkg}`, body));
    }),
  );

  output.appendLine('DepLedger extension activated.');
}

export function deactivate(): void {
  // Nothing to clean up: subprocesses exit with the CLI invocation.
}