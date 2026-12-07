import { cruise } from 'dependency-cruiser';
// The rulesFile is being read but violations are still empty
// Let's check if the rule is actually matching by looking at a module's valid property
const out = await cruise(['src/core'], { rulesFile: '.dependency-cruiser.cjs', cache: false }, undefined, undefined);
const probe = out.output.modules.find(m => m.source.includes('__probe__'));
console.log('probe module valid:', probe?.valid);
console.log('probe module:', JSON.stringify(probe, null, 2));
