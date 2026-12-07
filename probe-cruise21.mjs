import { cruise } from 'dependency-cruiser';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
// Let's check if the from.path pattern is matching
// The rule says from: { path: '^src/core' }
// Let's check what the actual module source paths look like
const out = await cruise(['src/core'], { ruleSet, cache: false }, undefined, undefined);
const sources = out.output.modules.map(m => m.source);
console.log('module sources:', sources.slice(0, 10));
console.log('probe source:', sources.find(s => s.includes('__probe__')));
