import { expect, test } from '../../src/stubs/playwright-test';

const auth = test.extend({
  authToken: async (_fixtures, use) => {
    await use('fixture-token');
  },
});

auth.use({
  viewport: { width: 1440, height: 900 },
  authToken: 'override-token',
});

auth.describe('Auth helper suite', () => {
  auth.beforeEach(async ({ authToken }) => {
    expect(authToken).toBe('override-token');
  });

  auth('uses overridden fixture value', async ({ authToken, page }) => {
    expect(authToken).toBe('override-token');
    expect(page).toBeDefined();
  });
});
