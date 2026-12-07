import { cruise } from 'dependency-cruiser';
// The cruise() function is not applying the rules. Let's check if we need to
// pass the rules differently. Looking at the depcruise CLI source...
// Actually, let's check if the issue is that cruise() needs the rules in a
// different format or if there's a bug in this version
const out = await cruise(['src/core'], { rulesFile: '.dependency-cruiser.cjs', cache: false }, undefined, undefined);
// Check if the probe module's dependency has a 'valid' property that's false
const probe = out.output.modules.find(m => m.source.includes('__probe__'));
const dep = probe?.dependencies?.[0];
console.log('dep valid:', dep?.valid);
console.log('dep keys:', Object.keys(dep || {}));
