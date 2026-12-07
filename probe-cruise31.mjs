import { cruise } from 'dependency-cruiser';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ruleSet = require('./.dependency-cruiser.cjs');
// Let's check if the issue is that the ruleSet needs to be in a specific format
// Actually, let's check if the issue is that the ruleSet is not being applied
// because the modules are not being analyzed with the rules
// Let's try a different approach: use the CLI's normalizeCliOptions
import normalizeCliOptions from 'dependency-cruiser/src/cli/normalize-cli-options.mjs';
const normalized = await normalizeCliOptions({ ruleSet, cache: false }, process.stderr);
console.log('normalized:', JSON.stringify(normalized, null, 2));
