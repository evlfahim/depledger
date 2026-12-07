import { cruise } from 'dependency-cruiser';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
// The CLI uses normalizeCliOptions which loads the config file and puts it in ruleSet
// Let's try passing the ruleSet with the options wrapper
const out = await cruise(['src/core'], { 
  ruleSet: {
    ...ruleSet,
    options: {
      baseDir: '/work/depledger',
    },
  },
  cache: false,
}, undefined, undefined);
console.log('violations:', JSON.stringify(out.output.summary.violations, null, 2));
