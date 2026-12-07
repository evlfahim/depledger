import { cruise } from 'dependency-cruiser';
// Let's check if the issue is that the ruleSet needs to be passed differently
// Actually, let's check if the CLI is using a different version of cruise
// Let's look at what the CLI actually does
import { execSync } from 'child_process';
const result = execSync('npx depcruise src/core --output-type json --no-cache', { encoding: 'utf8', cwd: '/work/depledger' });
const json = JSON.parse(result);
console.log('CLI violations:', JSON.stringify(json.summary?.violations, null, 2));
console.log('CLI optionsUsed:', JSON.stringify(json.summary?.optionsUsed, null, 2));
