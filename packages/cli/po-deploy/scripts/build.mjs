import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Reuse the starter stacks; Node cannot strip types inside an installed package.
const stacks = {
  cloudflare: ['alchemy.run.ts', 'deploy.mjs'],
  vps: ['alchemy.run.ts', 'scripts/config.mjs', 'scripts/deploy.mjs', 'scripts/remote.sh'],
};
for (const [target, paths] of Object.entries(stacks)) {
  for (const path of paths) {
    const source = new URL(`../../../../templates/po-selfhost-${target}/${path}`, import.meta.url);
    const isTypeScript = path.endsWith('.ts');
    const filename = isTypeScript ? path.replace(/\.ts$/, '.mjs') : path;
    const output = new URL(`../dist/stacks/${target}/${filename}`, import.meta.url);
    mkdirSync(dirname(fileURLToPath(output)), { recursive: true });
    if (isTypeScript) writeFileSync(output, stripTypeScriptTypes(readFileSync(source, 'utf8')));
    else copyFileSync(source, output);
  }
}
