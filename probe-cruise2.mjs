import { cruise } from 'dependency-cruiser';
// without rulesFile
const out = await cruise(['src/core'], { cache: false }, undefined, undefined);
console.log('no rulesFile violations:', JSON.stringify(out.output.summary.violations));
