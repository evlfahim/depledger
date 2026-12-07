import { cruise } from 'dependency-cruiser';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
// Let's check if the issue is that the ruleSet needs to be passed with the
// options wrapper that the CLI uses. Let's look at what normalizeCliOptions returns
// Actually, let's just check if the issue is that the ruleSet is not being applied
// because the modules are not being analyzed with the rules
// Let's try passing the ruleSet as a property of the options with the right structure
const out = await cruise(['src/core'], { 
  ruleSet: ruleSet,
  cache: false,
  // Maybe the issue is that we need to pass the rules differently
}, undefined, undefined);
console.log('violations:', out.output.summary.violations.length);
// Let's check if the issue is that the ruleSet is not being normalized
// Actually, let's check if the issue is that the ruleSet needs to be in a
// specific format. Let's look at the depcruise source to see what format it expects
