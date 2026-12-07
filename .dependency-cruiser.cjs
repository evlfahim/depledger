/**
 * Dependency-cruiser configuration for DepLedger.
 *
 * The core library in `src/core` must stay a pure, host-agnostic library:
 * no `vscode` API, no browser/DOM modules, no imports from the CLI, web
 * viewer or extension shells. Only relative imports and `node:` builtins
 * are allowed there. This is enforced both by these rules (run via
 * `npx depcruise src/core`) and by `test/layering.test.ts`.
 */
module.exports = {
  rules: [
    {
      name: 'core-no-vscode',
      comment:
        'src/core is a pure library: it must never import the vscode API. ' +
        'Editor integration lives in src/vscode as a thin shell.',
      severity: 'error',
      from: { pathRegex: '^src/core' },
      to: { pathRegex: '^vscode$' },
    },
    {
      name: 'core-no-dom-modules',
      comment:
        'src/core must not import browser/DOM modules (window, document, ' +
        'canvas, ...). Only node: builtins and relative imports are allowed.',
      severity: 'error',
      from: { pathRegex: '^src/core' },
      to: { pathRegex: '^(?!node:)(?![.])' },
    },
    {
      name: 'core-no-shell-imports',
      comment:
        'src/core must not import from the CLI, web viewer or extension ' +
        'shells; those are thin layers on top of the core.',
      severity: 'error',
      from: { pathRegex: '^src/core' },
      to: { pathRegex: '^src/(cli|web|vscode)' },
    },
  ],
};