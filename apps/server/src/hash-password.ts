import { createInterface } from 'node:readline/promises';
import { hash } from '@node-rs/argon2';

// Prints an argon2id hash for ADMIN_PASSWORD_HASH. Reads the password from stdin.
const rl = createInterface({ input: process.stdin, output: process.stderr });
const password = await rl.question('Password: ');
rl.close();
console.log(await hash(password));
