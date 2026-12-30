import { expect, test } from '../../src/stubs/playwright-test';

test.use({ viewport: { width: 1280, height: 720 } });

test.describe('Viewport compatibility suite', () => {
  test('reads page fixture', async ({ page }) => {
    expect(page).toBeDefined();
  });
});
