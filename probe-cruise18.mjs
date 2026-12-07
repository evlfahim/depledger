import { cruise } from 'dependency-cruiser';
// The CLI uses loadConfig to load the rules file and passes it as ruleSet
// Let's do the same
import loadConfig from 'dependency-cruiser/src/config-utl/extract-depcruise-config/index.mjs';
const ruleSet = await loadConfig('./.dependency-cruiser.cjs');
console.log('loaded ruleSet:', JSON.stringify(ruleSet, null, 2));
const out = await cruise(['src/core'], { ruleSet, cache: false }, undefined, undefined);
console.log('violations:', JSON.stringify(out.output.summary.violations, null, 2));
