import { cruise } from 'dependency-cruiser';
const out = await cruise(['src/core'], { rulesFile: '.dependency-cruiser.cjs', cache: false }, undefined, undefined);
const o = out.output;
console.log('violations:', JSON.stringify(o.summary.violations));
console.log('ruleSet?', Object.keys(o));
