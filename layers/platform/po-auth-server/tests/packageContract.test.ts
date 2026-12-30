import { expect, it } from 'vitest';

import * as build from '../tsdown.config';

it('keeps the standalone Worker identity entry separate from the Node server plugin', () => {
  expect(build.default).toMatchObject({
    entry: {
      index: 'src/exports/index.ts',
      apiContracts: 'src/exports/apiContracts.ts',
      'extensions/server': 'src/extensions/server.ts',
    },
    unbundle: true,
  });
});
