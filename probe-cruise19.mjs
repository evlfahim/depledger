import { cruise } from 'dependency-cruiser';
// Load the rules file directly and pass it as ruleSet
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
console.log('loaded ruleSet:', JSON.stringify(ruleSet, null, 2));
const out = await cruise(['src/core'], { ruleSet, cache: false }, undefined, undefined);
console.log('violations:', JSON.stringify(out.output.summary.violations, null, 2));
