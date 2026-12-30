import { expect, test } from '../../src/stubs/playwright-test';

test.describe('Serial compatibility suite', () => {
  test.describe.configure({ mode: 'serial' });

  test('first serial test', async () => {
    expect(true).toBe(true);
  });

  test('second serial test', async () => {
    expect(true).toBe(true);
  });
});
