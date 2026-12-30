import { execFileSync } from 'node:child_process';

import { expect, it } from 'vitest';

it('loads the canonical slot declaration in plain Node without browser or React runtime', () => {
  const declaration = new URL('../../src/lib/markdownMediaSlot.ts', import.meta.url).href;
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { markdownMediaReviewSlot as slot } from ${JSON.stringify(declaration)};
const panel = () => null;
const contribution = { version: 1, panel };
if (slot.slot !== 'author.media-review' || slot.parse(contribution) !== contribution) throw new Error('slot identity changed');
for (const input of [null, undefined, 'x', {}, { version: 2, panel }, { version: 1, panel: 'x' }]) {
  if (slot.parse(input) !== null) throw new Error('invalid contribution accepted');
}
console.log('pure slot ok');`,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  expect(output.trim()).toBe('pure slot ok');
});
