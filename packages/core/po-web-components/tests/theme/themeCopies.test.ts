import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const SOURCE = join(dirname(require.resolve('@agimon-ai/po-theme/package.json')), 'themes');
const COPIES = fileURLToPath(new URL('../../themes', import.meta.url));

it('ships byte-identical copies of every @agimon-ai/po-theme theme file', () => {
  const names = readdirSync(SOURCE).sort();
  expect(names.length).toBeGreaterThan(0);
  expect(readdirSync(COPIES).sort()).toEqual(names);
  for (const name of names) {
    expect(readFileSync(join(COPIES, name)).equals(readFileSync(join(SOURCE, name))), name).toBe(true);
  }
});

it('resolves the published themes subpath to the copied file', () => {
  expect(require.resolve('@agimon-ai/po-web-components/themes/po-nord-dark.json')).toBe(
    join(COPIES, 'po-nord-dark.json'),
  );
});
