import { cruise } from 'dependency-cruiser';
// try passing rules inline
const rules = {
  forbidden: [
    {
      name: 'core-no-dom-modules',
      severity: 'error',
      from: { path: '^src/core' },
      to: { pathNot: '^(src/core/|node:|fs|path|os|util|crypto|stream|events|buffer|url|child_process|readline|tty|zlib|assert|process|worker_threads|timers|querystring|string_decoder|net|dns|http|https|async_hooks|perf_hooks|module|constants|inspector|dgram|cluster|vm|v8|string_decoder|diagnostics_channel|sea|sqlite)' },
    },
  ],
};
const out = await cruise(['src/core'], { rules, cache: false }, undefined, undefined);
console.log('inline rules violations:', JSON.stringify(out.output.summary.violations));
