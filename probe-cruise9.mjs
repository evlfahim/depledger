import { cruise } from 'dependency-cruiser';
// Try the exact same rules as the CLI uses
const out = await cruise(['src/core'], { cache: false }, undefined, undefined);
console.log('modules:', out.output.modules.length);
console.log('summary:', JSON.stringify(out.output.summary, null, 2));
