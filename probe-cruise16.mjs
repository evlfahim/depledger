import { cruise } from 'dependency-cruiser';
// Let's check the depcruise source to understand how rules are applied
// Actually, let's just check if the CLI is using a different code path
import { execSync } from 'child_process';
const result = execSync('npx depcruise src/core --output-type json', { encoding: 'utf8', cwd: '/work/depledger' });
const json = JSON.parse(result);
console.log('CLI violations:', json.summary?.violations?.length);
console.log('CLI exitCode:', json.summary?.advisedExitCode);
