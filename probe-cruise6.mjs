import { cruise } from 'dependency-cruiser';
// Check if rules are being applied at all
const rules = {
  forbidden: [
    {
      name: 'test-rule',
      severity: 'error',
      from: {},
      to: { path: 'node_modules' },
    },
  ],
};
const out = await cruise(['src/core'], { rules, cache: false }, undefined, undefined);
console.log('violations with test-rule:', JSON.stringify(out.output.summary.violations, null, 2));
