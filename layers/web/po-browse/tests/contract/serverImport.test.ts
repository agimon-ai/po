import { execFileSync } from 'node:child_process';

import { expect, it } from 'vitest';

it('imports the built server without resolving Playwright', () => {
  // A fresh process observes both ESM imports and the spec stub's createRequire.
  const probe = `
    import { registerHooks } from 'node:module';
    const seen = new Set();
    registerHooks({
      resolve(specifier, context, next) {
        const name = specifier.split('/')[0];
        if (['playwright', 'playwright-core', '@playwright', 'cloakbrowser'].includes(name)) seen.add(specifier);
        return next(specifier, context);
      },
    });
    await import('./dist/extensions/server.mjs');
    console.log(JSON.stringify([...seen]));
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('../..', import.meta.url),
    encoding: 'utf8',
  });
  expect(output.trim()).toBe('[]');
});
