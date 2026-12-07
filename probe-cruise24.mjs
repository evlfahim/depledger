import { cruise } from 'dependency-cruiser';
// Let's check if the issue is that the ruleSet needs to have a specific structure
// Looking at the depcruise source, it seems like the ruleSet might need to be
// wrapped in a specific way. Let's check the CLI output to see what it passes
import { execSync } from 'child_process';
const result = execSync('npx depcruise src/core --output-type json --no-cache', { encoding: 'utf8', cwd: '/work/depledger' });
const json = JSON.parse(result);
console.log('CLI ruleSet:', JSON.stringify(json.summary?.optionsUsed?.ruleSet, null, 2));
