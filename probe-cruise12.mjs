import { cruise } from 'dependency-cruiser';
// The rule's to.pathNot regex is the issue - let's test it directly
const regex = /^(src\/core\/|node:|fs|path|os|util|crypto|stream|events|buffer|url|child_process|readline|tty|zlib|assert|process|worker_threads|timers|querystring|string_decoder|net|dns|http|https|async_hooks|perf_hooks|module|constants|inspector|dgram|cluster|vm|v8|string_decoder|diagnostics_channel|sea|sqlite)/;
const testPath = 'node_modules/commander/index.js';
console.log('regex test:', regex.test(testPath));
console.log('regex test src/core:', regex.test('src/core/ledger.ts'));
console.log('regex test fs:', regex.test('fs'));
console.log('regex test fs/promises:', regex.test('fs/promises'));
