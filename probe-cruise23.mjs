import { cruise } from 'dependency-cruiser';
// Let's check if the issue is that cruise() needs the rules in a different way
// Looking at the depcruise source, it seems like the ruleSet needs to be
// normalized first. Let's check if there's a normalizeRuleSet export
import * as dc from 'dependency-cruiser';
console.log('exports:', Object.keys(dc));
