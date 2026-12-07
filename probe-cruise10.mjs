import { cruise } from 'dependency-cruiser';
// The issue: cruise() without rulesFile doesn't apply any rules
// Let's check if the rulesFile option is being read
const out = await cruise(['src/core'], { rulesFile: '.dependency-cruiser.cjs', cache: false }, undefined, undefined);
console.log('with rulesFile violations:', JSON.stringify(out.output.summary.violations, null, 2));
console.log('optionsUsed:', JSON.stringify(out.output.summary.optionsUsed, null, 2));
