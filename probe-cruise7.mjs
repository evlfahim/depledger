import { cruise } from 'dependency-cruiser';
// Try with a rule that should definitely match
const rules = {
  forbidden: [
    {
      name: 'no-npm',
      severity: 'error',
      from: { path: 'src/core' },
      to: { dependencyTypes: ['npm'] },
    },
  ],
};
const out = await cruise(['src/core'], { rules, cache: false }, undefined, undefined);
console.log('violations:', JSON.stringify(out.output.summary.violations, null, 2));
console.log('modules with deps:', out.output.modules.filter(m => m.dependencies.length > 0).length);
