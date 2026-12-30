import { execFileSync } from 'node:child_process';

import { expect, it } from 'vitest';

it('imports the built server without resolving story parsing, browser or bundling dependencies', () => {
  // Use a clean process because Vitest itself loads Vite.
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import { registerHooks } from 'node:module';
    const heavy = new Set();
    registerHooks({
      resolve(id, context, next) {
        for (const name of ['storybook', '@storybook', 'playwright', 'playwright-core', 'vite', '@vitejs', '@tailwindcss/vite', 'vite-plugin-singlefile']) {
          if (id === name || id.startsWith(name + '/')) heavy.add(id);
        }
        return next(id, context);
      },
    });
    await import ('./dist/extensions/server.mjs');
    console.log(JSON.stringify([...heavy]));
  `,
    ],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(output)).toEqual([]);
});
