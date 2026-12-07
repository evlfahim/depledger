import { cruise } from 'dependency-cruiser';
const out = await cruise(['src/core'], { cache: false }, undefined, undefined);
const o = out.output;
console.log('optionsUsed:', JSON.stringify(o.summary.optionsUsed, null, 2));
