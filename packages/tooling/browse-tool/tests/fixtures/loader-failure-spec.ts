import { test } from '../../src/stubs/playwright-test';

test('placeholder test', async () => {
  // This file should never load successfully because the module throws below.
});

throw new Error('intentional import failure for loader cleanup');
