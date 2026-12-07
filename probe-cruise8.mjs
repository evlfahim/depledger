import { cruise } from 'dependency-cruiser';
// Check if the from.path pattern is the issue
const rules = {
  forbidden: [
    {
      name: 'no-npm-any',
      severity: 'error',
      from: {},
      to: { dependencyTypes: ['npm'] },
    },
  ],
};
const out = await cruise(['src/core'], { rules, cache: false }, undefined, undefined);
console.log('violations:', JSON.stringify(out.output.summary.violations, null, 2));
