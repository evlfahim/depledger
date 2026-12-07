import { cruise } from 'dependency-cruiser';
// The regex is correct, so the rule should match. Let's check if the rule is
// actually being applied by looking at the ruleSet in the output
const out = await cruise(['src/core'], { rulesFile: '.dependency-cruiser.cjs', cache: false }, undefined, undefined);
console.log('full output keys:', Object.keys(out));
console.log('output keys:', Object.keys(out.output));
// Check if there's a ruleSet or similar
if (out.output.ruleSet) console.log('ruleSet:', JSON.stringify(out.output.ruleSet, null, 2));
if (out.output.rules) console.log('rules:', JSON.stringify(out.output.rules, null, 2));
