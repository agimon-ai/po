// Nx runs runtime inputs at the workspace root. Build scripts resolve paths from the package.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const file = process.env.PO_PLUGIN_SELECTION;
if (process.env.PO_CLOUDFLARE_PERSONAL === '1') {
  process.stdout.write('personal:');
  if (process.env.PO_SPLIT_IMAGES === '1') process.stdout.write('images:');
  if (process.env.PO_SPLIT_PROVIDERS === '1') process.stdout.write('providers:');
  if (process.env.PO_SPLIT_CODEMODE === '1') process.stdout.write('codemode:');
}
console.log(
  file === undefined
    ? 'full'
    : createHash('sha256')
        .update(readFileSync(resolve(import.meta.dirname, '..', file)))
        .digest('hex'),
);
