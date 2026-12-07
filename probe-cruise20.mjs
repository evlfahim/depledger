import { cruise } from 'dependency-cruiser';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
// The ruleSet is loaded but violations are still empty
// Let's check if the rule is actually being applied by looking at the module's valid property
const out = await cruise(['src/core'], { ruleSet, cache: false }, undefined, undefined);
const probe = out.output.modules.find(m => m.source.includes('__probe__'));
console.log('probe valid:', probe?.valid);
console.log('probe deps:', JSON.stringify(probe?.dependencies, null, 2));
// Check if there's a 'rules' property on the module
console.log('probe rules:', JSON.stringify(probe?.rules, null, 2));
