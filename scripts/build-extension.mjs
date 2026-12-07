#!/usr/bin/env node
/**
 * esbuild bundling config for the VS Code extension.
 *
 * Bundles src/extension/extension.ts into src/extension/dist/extension.js
 * (CommonJS, the format VS Code expects for extensions). The `vscode`
 * module is provided by the editor at runtime and stays external.
 *
 * Used by `npm run package` (step 16) and runnable directly:
 *   node scripts/build-extension.mjs
 */

import { build } from 'esbuild';

await build({
  entryPoints: ['src/extension/extension.ts'],
  outfile: 'src/extension/dist/extension.js',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['vscode'],
  sourcemap: true,
  minify: false,
  logLevel: 'info',
});