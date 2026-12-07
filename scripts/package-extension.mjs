#!/usr/bin/env node
/**
 * Packages the VS Code extension into a .vsix.
 *
 * 1. Bundles src/extension/extension.ts with esbuild (via build-extension.mjs).
 * 2. Assembles a staging folder in the OS temp directory containing the
 *    extension manifest, the bundled extension code and a README.
 * 3. Zips it (fflate, pure JS, no native deps) into release/depledger-vscode-<version>.vsix.
 *
 * A .vsix is just a zip with an `extension/` folder and a [Content_Types].xml
 * at the root, so we build it manually instead of requiring `vsce`.
 *
 * Usage: npm run package
 */

import { mkdtemp, rm, mkdir, copyFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { zipSync, strToU8 } from 'fflate';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const extDir = join(repoRoot, 'src', 'extension');

// 1. Bundle with esbuild (build-extension.mjs runs the build on import).
await import('./build-extension.mjs');

const bundled = join(extDir, 'dist', 'extension.js');
const bundledMap = `${bundled}.map`;
if (!existsSync(bundled)) {
  console.error('esbuild did not produce src/extension/dist/extension.js');
  process.exit(1);
}

// 2. Stage the vsix layout in a temp folder.
const manifest = JSON.parse(readFileSync(join(extDir, 'package.json'), 'utf8'));
const version = manifest.version ?? '0.0.0';
const staging = await mkdtemp(join(tmpdir(), 'depledger-vsix-'));
try {
  const extRoot = join(staging, 'extension');
  await mkdir(join(extRoot, 'dist'), { recursive: true });

  await copyFile(join(extDir, 'package.json'), join(extRoot, 'package.json'));
  await copyFile(bundled, join(extRoot, 'dist', 'extension.js'));
  if (existsSync(bundledMap)) {
    await copyFile(bundledMap, join(extRoot, 'dist', 'extension.js.map'));
  }

  const readmePath = join(repoRoot, 'README.md');
  if (existsSync(readmePath)) {
    await copyFile(readmePath, join(extRoot, 'README.md'));
  }
  const licensePath = join(repoRoot, 'LICENSE');
  if (existsSync(licensePath)) {
    await copyFile(licensePath, join(extRoot, 'LICENSE'));
  }

  await writeFile(
    join(staging, '[Content_Types].xml'),
    strToU8(
      '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n' +
        '  <Default Extension=".json" ContentType="application/json"/>\n' +
        '  <Default Extension=".js" ContentType="application/javascript"/>\n' +
        '  <Default Extension=".map" ContentType="application/json"/>\n' +
        '  <Default Extension=".md" ContentType="text/markdown"/>\n' +
        '</Types>\n',
    ),
  );

  // 3. Zip the staging folder into release/<name>-<version>.vsix.
  const files = {};
  for (const entry of await readdir(staging, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const rel = join(entry.parentPath ?? staging, entry.name).replaceAll(`${staging}/`, '');
    files[rel.replaceAll('\\', '/')] = readFileSync(join(entry.parentPath ?? staging, entry.name));
  }
  const zip = zipSync(files, { level: 6 });

  const outDir = join(repoRoot, 'release');
  await mkdir(outDir, { recursive: true });
  const outFile = join(outDir, `depledger-vscode-${version}.vsix`);
  await writeFile(outFile, zip);

  console.log(`Packaged ${outFile} (${zip.byteLength} bytes, ${Object.keys(files).length} files)`);
} finally {
  await rm(staging, { recursive: true, force: true });
}