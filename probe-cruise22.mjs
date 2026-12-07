import { cruise } from 'dependency-cruiser';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
// The source path is 'src/core/__probe__.ts' which should match '^src/core'
// Let's check if the rule is being normalized correctly
// Actually, let's check if the issue is that the rule needs to be in a specific format
// Let's try a simpler rule that should definitely match
const simpleRuleSet = {
  forbidden: [
    {
      name: 'test-simple',
      severity: 'error',
      from: { path: '^src/core' },
      to: { path: 'node_modules' },
    },
  ],
};
const out = await cruise(['src/core'], { ruleSet: simpleRuleSet, cache: false }, undefined, undefined);
console.log('simple rule violations:', JSON.stringify(out.output.summary.violations, null, 2));
