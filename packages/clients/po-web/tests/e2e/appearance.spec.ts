import { expect, test } from '../support/cockpit';

/** What every surface is coloured from; reading it proves a theme actually landed. */
const BACKGROUND = '--po-bg';

/** Runs in the page, so the token comes in as an argument rather than a closure. */
const readToken = (token: string): string => getComputedStyle(document.documentElement).getPropertyValue(token).trim();

test('ships the light theme by default and names it on the root', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'po-one-light');
  expect(await page.evaluate(readToken, BACKGROUND)).toBe('#f3e9dc');
});

test('switches the whole cockpit to another theme and remembers it', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-appearance').click();
  await expect(page.getByTestId('appearance-settings')).toBeVisible();
  await expect(page.getByTestId('theme-po-one-light')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('theme-po-one-dark')).toHaveCount(0);

  await page.getByTestId('theme-po-nord-dark').click();

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'po-nord-dark');
  expect(await page.evaluate(readToken, BACKGROUND)).toBe('#2e3440');
  // The derived tokens follow the palette even though the Nord theme pins none.
  expect(await page.evaluate(readToken, '--po-tint-blue')).toContain('color-mix');
  await expect(page.getByTestId('theme-po-nord-dark')).toHaveAttribute('data-selected', 'true');

  // The choice is the browser's, so it survives a reload with no session involved.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'po-nord-dark');
  expect(await page.evaluate(readToken, BACKGROUND)).toBe('#2e3440');
});

test('falls back to the shipped theme when the stored name is unknown', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await page.evaluate(() => window.localStorage.setItem('po.web.theme', 'po-one-dark'));
  await page.reload();
  await cockpit.session.waitForAttach();

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'po-one-light');
  // The unusable preference is forgotten rather than retried on every load.
  expect(await page.evaluate(() => window.localStorage.getItem('po.web.theme'))).toBeNull();
});

test('draws every heading and body role in IBM Plex Sans that actually loaded', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-appearance').click();
  await expect(page.getByTestId('appearance-settings')).toBeVisible();

  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    const faces = [...document.fonts].map((face) => ({
      family: face.family.replace(/["']/g, ''),
      status: face.status,
    }));
    // The bytes, not just a declaration: a declared family can pass with a fallback painted.
    const woff2 = performance
      .getEntriesByType('resource')
      .filter((entry) => /ibm-plex-sans.*\.woff2/u.test(entry.name))
      .map((entry) => (entry as PerformanceResourceTiming).decodedBodySize);
    return { faces, woff2 };
  });
  expect(fonts.faces.some((face) => face.family === 'IBM Plex Sans Variable' && face.status === 'loaded')).toBe(true);
  expect(fonts.faces.some((face) => /serif/iu.test(face.family) && !/sans/iu.test(face.family))).toBe(false);
  expect(fonts.woff2.some((bytes) => bytes > 0)).toBe(true);

  const role = (slot: string) =>
    page
      .locator(`[data-slot="${slot}"]`)
      .first()
      .evaluate((element) => {
        const style = getComputedStyle(element);
        return { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight };
      });
  // Size and weight carry the hierarchy now that headings and body share one family.
  for (const [slot, size, weight] of [
    ['settings-title', '22px', '600'],
    ['settings-section-title', '15px', '600'],
    ['settings-description', '13px', '400'],
    ['settings-section-description', '12px', '400'],
  ] as const) {
    const computed = await role(slot);
    expect(computed.family, slot).toMatch(/^"?IBM Plex Sans Variable/u);
    expect(computed.size, slot).toBe(size);
    expect(computed.weight, slot).toBe(weight);
  }
});
