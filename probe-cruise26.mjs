import { cruise } from 'dependency-cruiser';
// The CLI finds the violation but cruise() doesn't
// Let's check if the issue is that cruise() needs the rulesFile to be absolute
import { resolve } from 'path';
const rulesFile = resolve('.dependency-cruiser.cjs');
console.log('absolute rulesFile:', rulesFile);
const out = await cruise(['src/core'], { rulesFile, cache: false }, undefined, undefined);
console.log('violations with absolute path:', JSON.stringify(out.output.summary.violations, null, 2));
