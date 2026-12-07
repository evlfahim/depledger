import { cruise } from 'dependency-cruiser';
// Let's check if the issue is that the ruleSet needs to be in a specific format
// Actually, let's check if the issue is that the ruleSet is not being applied
// because the modules are not being analyzed with the rules
// Let's check if the issue is that we need to pass the rules differently
// Actually, let's just check if the CLI is using a different code path
// Let's look at the CLI source to see how it calls cruise
import { execSync } from 'child_process';
const result = execSync('cat node_modules/dependency-cruiser/bin/dependency-cruiser.mjs', { encoding: 'utf8', cwd: '/work/depledger' });
console.log(result.slice(0, 2000));
