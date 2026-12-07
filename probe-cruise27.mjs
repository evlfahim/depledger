import { cruise } from 'dependency-cruiser';
// Let's check if the issue is that cruise() is not applying the rules at all
// Let's look at the actual cruise implementation more carefully
// Actually, let's check if the issue is that we need to pass the rules in a
// different format. Let's try passing the rules as a property of the options
const out = await cruise(['src/core'], { 
  rulesFile: '.dependency-cruiser.cjs',
  cache: false,
  // Maybe the rules need to be in a 'ruleSet' property?
}, undefined, undefined);
console.log('violations:', out.output.summary.violations.length);
// Let's check if the issue is that the ruleSet is not being loaded
// Actually, let's check the depcruise source to see how it loads the rules
