// Valide, depuis un terminal du propriétaire, la clé d’accès qu’un téléphone jumelé attend.
// Usage : node server/tools/validate-access-key.mjs /chemin/absolu/vers/devices.sqlite
// L’outil n’ouvre aucun port et ne lit aucun secret de connexion. Il demande une saisie humaine.
import { stdin, stdout, argv, exit } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { validateFromTerminal } from '../dist/src/access-key-terminal.js';

const path = argv[2];
if (!path || argv.length !== 3) {
  console.error('Usage : node server/tools/validate-access-key.mjs /chemin/absolu/vers/devices.sqlite');
  exit(2);
}
if (!stdin.isTTY || !stdout.isTTY) {
  console.error('Cet outil attend une personne devant un terminal. Il refuse une entrée envoyée par un programme.');
  exit(2);
}
const lines = createInterface({ input: stdin, output: stdout });
const code = await validateFromTerminal(path, { ask: question => lines.question(question), print: line => console.log(line) }).finally(() => lines.close());
exit(code);
