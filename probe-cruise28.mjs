import { cruise } from 'dependency-cruiser';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
// The ruleSet is being passed but the violations are still empty
// Let's check if the issue is that the ruleSet needs to be normalized first
// Actually, let's check if the issue is that the ruleSet is not being applied
// Let's try passing the ruleSet directly without loading it from a file
const out = await cruise(['src/core'], { 
  ruleSet: {
    forbidden: [
      {
        name: 'test-direct',
        severity: 'error',
        from: { path: '^src/core' },
        to: { dependencyTypes: ['npm'] },
      },
    ],
  },
  cache: false,
}, undefined, undefined);
console.log('direct ruleSet violations:', JSON.stringify(out.output.summary.violations, null, 2));
