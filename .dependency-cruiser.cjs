/**
 * Dependency-cruiser configuration for DepLedger.
 *
 * The core library in `src/core` must stay a pure, host-agnostic library:
 * no `vscode` API, no browser/DOM modules, no imports from the CLI, web
 * viewer or extension shells. Only relative imports and `node:` builtins
 * are allowed there. This is enforced both by these rules (run via
 * `npx depcruise src/core`) and by `test/layering.test.ts`.
 *
 * Notes on the regexes:
 * - `from.path` is matched against the module source file path.
 * - `to.path` is matched against the *resolved* module path; dependency-cruiser
 *   strips the `node:` protocol prefix, so core builtins appear as bare names
 *   (e.g. `fs/promises`, `path`) with `protocol: "node:"`.
 */
module.exports = {
  forbidden: [
    {
      name: 'core-no-vscode',
      comment:
        'src/core is a pure library: it must never import the vscode API. ' +
        'Editor integration lives in src/vscode as a thin shell.',
      severity: 'error',
      from: { path: '^src/core' },
      to: { path: '^vscode$' },
    },
    {
      name: 'core-no-dom-modules',
      comment:
        'src/core must not import browser/DOM modules (window, document, ' +
        'canvas, ...) or any npm package. Only node: builtins and relative ' +
        'imports are allowed. depcruise resolves relative imports to ' +
        'project-relative paths (src/core/...) and strips the node: prefix ' +
        'from builtins (e.g. fs/promises), so both forms are allow-listed ' +
        'here; anything else (npm packages resolving under node_modules/, ' +
        'DOM globals, vscode) is a violation.',
      severity: 'error',
      from: { path: '^src/core' },
      to: {
        pathNot:
          '^(src/core/|node:|fs|path|os|util|crypto|stream|events|buffer|url|' +
          'child_process|readline|tty|zlib|assert|process|worker_threads|' +
          'timers|querystring|string_decoder|net|dns|http|https|async_hooks|' +
          'perf_hooks|module|constants|inspector|dgram|cluster|vm|v8|' +
          'string_decoder|diagnostics_channel|sea|sqlite)',
      },
    },
    {
      name: 'core-no-shell-imports',
      comment:
        'src/core must not import from the CLI, web viewer or extension ' +
        'shells; those are thin layers on top of the core.',
      severity: 'error',
      from: { path: '^src/core' },
      to: { path: '^src/(cli|web|vscode)' },
    },
  ],
};