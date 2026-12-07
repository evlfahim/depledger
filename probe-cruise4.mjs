import { cruise } from 'dependency-cruiser';
const out = await cruise(['src/core'], { cache: false }, undefined, undefined);
const o = out.output;
const probe = o.modules.find(m => m.source.includes('__probe__'));
console.log('probe deps:', JSON.stringify(probe?.dependencies?.map(d => ({module: d.module, resolved: d.resolved, types: d.dependencyTypes})), null, 2));
console.log('total modules:', o.modules.length);
console.log('summary keys:', Object.keys(o.summary));
