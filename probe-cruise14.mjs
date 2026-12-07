import { cruise } from 'dependency-cruiser';
// Let's check the exitCode
const out = await cruise(['src/core'], { rulesFile: '.dependency-cruiser.cjs', cache: false }, undefined, undefined);
console.log('exitCode:', out.exitCode);
console.log('violations:', out.output.summary.violations.length);
console.log('error count:', out.output.summary.error);
