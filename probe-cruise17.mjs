import { cruise } from 'dependency-cruiser';
// The CLI finds the violation but cruise() doesn't. Let's check if cruise()
// needs the rules to be passed as a third argument or something
const out = await cruise(['src/core'], { rulesFile: '.dependency-cruiser.cjs', cache: false }, undefined, undefined);
// Let's check the actual cruise function signature
console.log('cruise function:', typeof cruise);
console.log('cruise length:', cruise.length);
