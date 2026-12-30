import { expect, test } from '../support/cockpit';

/** The package's id is its name without the scope and `po-` prefix; its theme is published under it. */
const MIDNIGHT = 'test-template-customisation-midnight';
/** Its backdrop's `web.backdrop` value: `<pluginId>/<fill id>`. Installing it never switches the background. */
const BACKDROP = 'test-template-customisation/backdrop';

test.use({ assets: 'synced', viewport: { width: 1280, height: 800 } });

for (const template of ['po-template-advanced', 'po-template-elegant']) {
  test.describe(`a person's own package customising ${template}`, () => {
    test.beforeEach(async ({ page, cockpit }) => {
      cockpit.sessions[0]!.replaceEntries([]);
      await page.goto(`${cockpit.url}/settings/appearance`);
      await page.getByTestId(`template-${template}`).click();
      await expect(page.getByTestId('template-origin')).toContainText(template);
    });

    test('offers its theme in Appearance and applies it', async ({ page }) => {
      const card = page.getByTestId('plugin-theme-list').getByTestId(`theme-${MIDNIGHT}`);
      await card.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', MIDNIGHT);
      await page.reload();
      // The snapshot paints the plugin theme before the plugins load, and it survives their arrival.
      await expect(page.locator('html')).toHaveAttribute('data-theme', MIDNIGHT);
      const bg = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--po-bg').trim(),
      );
      expect(bg).toBe('#070a18');
    });

    test('draws its chosen backdrop, regions and CSS around the conversation', async ({ page, cockpit }) => {
      const card = page.getByTestId(`backdrop-${BACKDROP}`);
      await card.click();
      await expect(card).toHaveAttribute('data-selected', 'true');
      await page.goto(cockpit.sessionUrl);
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);

      await expect(page.getByTestId('customisation-backdrop')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-po-backdrop', 'on');
      await expect(page.locator('[data-po-region="content"]').first()).toHaveCSS('backdrop-filter', 'blur(1px)');

      // On a phone the rail slides over the conversation, so its wash goes opaque instead of showing text through.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator('[data-po-region="rail"]').first()).not.toHaveCSS('background-color', /rgba|\/ 0?\.\d/);
      await page.setViewportSize({ width: 1280, height: 800 });

      await expect(page.getByTestId('customisation-composer-frame').locator('[data-po-region="composer"]')).toHaveCount(
        1,
      );
      await expect(page.getByTestId('composer-input')).toBeVisible();
      await expect(page.getByTestId('customisation-welcome')).toBeVisible();

      // `@layer po-user` beats the composer's `pt-3` utility; the unlayered rail rule beats everything.
      await expect(page.locator('[data-po-region="composer"]')).toHaveCSS('padding-top', '20px');
      await expect(page.locator('[data-po-region="rail"]').first()).toHaveCSS('box-shadow', /inset/);
    });

    test('keeps the composer when an override throws', async ({ page, cockpit }) => {
      await page.goto(cockpit.sessionUrl);
      await page.evaluate(() => window.localStorage.setItem('po.test.boom', '1'));
      await page.reload();
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      await expect(page.getByTestId('composer-input')).toBeVisible();
    });
  });
}
