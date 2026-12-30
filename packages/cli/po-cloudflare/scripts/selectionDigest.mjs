// Nx runs runtime inputs at the workspace root. Build scripts resolve paths from the package.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const file = process.env.PO_PLUGIN_SELECTION;
console.log(
  file === undefined
    ? 'full'
    : createHash('sha256')
        .update(readFileSync(resolve(import.meta.dirname, '..', file)))
        .digest('hex'),
);
