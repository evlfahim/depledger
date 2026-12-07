#!/usr/bin/env node
/**
 * README structure check for step 17.
 *
 * Verifies that README.md documents the required sections:
 *   - quickstart
 *   - offline mode
 *   - ledger format
 *   - policy config
 *   - step-by-step instructions for wrapping the core as a CLI,
 *     VS Code extension or other plugin
 *
 * Exits 0 when every required section is present, 1 otherwise.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readmePath = join(root, 'README.md');

const text = readFileSync(readmePath, 'utf8');

/** Extract the content of a `## <title>` section (up to the next `## `). */
function section(title) {
  const re = new RegExp(`^##\\s+${title}\\s*$([\\s\\S]*?)(?=^##\\s|$$)`, 'mi');
  const m = text.match(re);
  return m ? m[1] : null;
}

const checks = [];

function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}

// 1. Title and intro
check('title', /^#\s+DepLedger/m.test(text), 'missing "# DepLedger" heading');

// 2. Quickstart
const quickstart = section('Quickstart');
check('quickstart section', quickstart !== null, 'missing "## Quickstart"');
if (quickstart) {
  check(
    'quickstart: install + build',
    /npm install/.test(quickstart) && /npm run build/.test(quickstart),
    'quickstart must show npm install and npm run build',
  );
  check(
    'quickstart: pin add with reason',
    /pin add\s+\S+\s+--pin-version/.test(quickstart) && /--reason/.test(quickstart),
    'quickstart must show `pin add <pkg> --pin-version ... --reason ...`',
  );
  check(
    'quickstart: bump plan + apply',
    /bump plan/.test(quickstart) && /bump apply/.test(quickstart),
    'quickstart must show the bump plan/apply workflow',
  );
  check(
    'quickstart: audit gate',
    /audit --ci/.test(quickstart),
    'quickstart must show the audit --ci gate',
  );
}

// 3. Offline mode
const offline = section('Offline mode');
check('offline section', offline !== null, 'missing "## Offline mode"');
if (offline) {
  check(
    'offline: --offline flag documented',
    /--offline/.test(offline),
    'offline section must document the --offline flag',
  );
  check(
    'offline: fixture file shape',
    /offline-data\.json/.test(offline) && /advisories/.test(offline),
    'offline section must reference the fixture file and its shape',
  );
  check(
    'offline: no network / no keys',
    /zero network|no network|no keys/i.test(offline),
    'offline section must state that no network or keys are needed',
  );
}

// 4. Ledger format
const ledger = section('Ledger format');
check('ledger section', ledger !== null, 'missing "## Ledger format"');
if (ledger) {
  check(
    'ledger: JSONL / append-only',
    /newline-delimited JSON|JSONL/i.test(ledger) && /append-only/i.test(ledger),
    'ledger section must describe the append-only JSONL format',
  );
  check(
    'ledger: event kinds',
    ['pin', 'bump', 'reject', 'rollback', 'note'].every((k) => ledger.includes(k)),
    'ledger section must list all event kinds (pin, bump, reject, rollback, note)',
  );
  check(
    'ledger: example events',
    /```jsonl/.test(ledger),
    'ledger section must include a jsonl example',
  );
}

// 5. Policy config
const policy = section('Policy config');
check('policy section', policy !== null, 'missing "## Policy config"');
if (policy) {
  check(
    'policy: JSON config example',
    /```json/.test(policy) && /criticalCveMaxAgeDays/.test(policy),
    'policy section must show a JSON policy example',
  );
  check(
    'policy: all keys documented',
    ['criticalCveMaxAgeDays', 'maxRiskScore', 'minReasonLength', 'flagWeakReasons', 'reasonsOnly']
      .every((k) => policy.includes(k)),
    'policy section must document every policy key',
  );
  check(
    'policy: exit codes',
    /exit code/i.test(policy) && /\|\s*2\s*\|/.test(policy) && /\|\s*4\s*\|/.test(policy),
    'policy section must document the distinct exit codes',
  );
}

// 6. Plugin wrapping instructions
const wrapping = section('Wrapping the core as a CLI, VS Code extension or other plugin');
check(
  'wrapping section',
  wrapping !== null,
  'missing "## Wrapping the core as a CLI, VS Code extension or other plugin"',
);
if (wrapping) {
  check(
    'wrapping: NDJSON protocol',
    /--json/.test(wrapping) && /NDJSON|newline-delimited JSON/i.test(wrapping),
    'wrapping section must document the --json NDJSON protocol',
  );
  check(
    'wrapping: VS Code extension',
    /VS Code/.test(wrapping) && /src\/extension/.test(wrapping),
    'wrapping section must cover the VS Code extension',
  );
  check(
    'wrapping: other hosts',
    /JetBrains|Neovim|CI bot/i.test(wrapping),
    'wrapping section must cover other plugin hosts',
  );
  check(
    'wrapping: numbered steps',
    /^\s*1\.\s/m.test(wrapping) && /^\s*4\.\s/m.test(wrapping),
    'wrapping section must contain step-by-step numbered instructions',
  );
}

// 7. Development section still present (keeps README actionable)
check('development section', section('Development') !== null, 'missing "## Development"');

// Report
let failed = 0;
for (const c of checks) {
  if (c.ok) {
    console.log(`  ok   ${c.name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${c.name}: ${c.detail}`);
  }
}

if (failed > 0) {
  console.error(`\nREADME check failed: ${failed}/${checks.length} checks failed.`);
  process.exit(1);
}
console.log(`\nREADME check passed: ${checks.length}/${checks.length} checks ok.`);