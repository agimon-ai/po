import { expect, test } from '../support/cockpit';
import { registerVoice } from './manualVoice.helpers';

test.describe('advanced responsive session frame', () => {
  // Advanced keeps the inline selection bar visible alongside the composer.
  test.use({ template: 'po-template-advanced' });

  test('keeps the conversation full width and moves composition surfaces into mobile drawers', async ({
    page,
    cockpit,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();

    await expect(page.getByTestId('session-rail-panel')).toBeHidden();
    await expect(page.getByTestId('activity-dock')).toBeHidden();
    await expect(page.getByTestId('timeline')).toBeVisible();
    await expect(page.getByTestId('composer-input')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(page.getByTestId('agent-model')).toHaveCSS('text-overflow', 'ellipsis');
    // The selector row scrolls horizontally rather than squeezing labels below readable widths.
    await page.getByTestId('axis-model').scrollIntoViewIfNeeded();
    const modelBox = await page.getByTestId('axis-model').boundingBox();
    expect(modelBox).not.toBeNull();
    expect(modelBox?.width).toBeGreaterThanOrEqual(96);
    expect((modelBox?.x ?? 0) + (modelBox?.width ?? 0)).toBeLessThanOrEqual(390);

    await page.getByTestId('mobile-sessions-open').click();
    await expect(page.getByTestId('session-rail-panel')).toBeVisible();
    await expect(page.getByTestId('session-card-s1')).toBeVisible();
    await page.getByTestId('mobile-sessions-close').click();
    await expect(page.getByTestId('session-rail-panel')).toBeHidden();

    await page.getByTestId('mobile-activity-open').click();
    await expect(page.getByTestId('activity-dock')).toBeVisible();
    await page.getByTestId('activity-close').click();
    await expect(page.getByTestId('activity-dock')).toBeHidden();
  });
});

test('opens settings navigation in a bottom sheet on a phone and restores the sidebar on wider screens', async ({
  page,
  cockpit,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await page.getByTestId('mobile-sessions-open').click();
  await page.getByTestId('settings-open').click();

  await expect(page.getByTestId('settings-menu')).toBeHidden();
  await expect(page.getByTestId('settings-menu-open')).toBeVisible();
  await page.getByTestId('settings-menu-open').click();
  const sheet = page.getByTestId('settings-menu-sheet');
  await expect(sheet).toBeVisible();
  // DialogContent's animate-po-pop runs briefly when opening; poll until the sheet settles flush.
  await expect
    .poll(async () => {
      const sheetBox = await sheet.boundingBox();
      return sheetBox ? Math.abs(sheetBox.y + sheetBox.height - 844) : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(1);

  await sheet.getByTestId('settings-section-appearance').click();
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId('appearance-settings')).toBeVisible();
  await expect(page.getByTestId('session-rail-panel')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.setViewportSize({ width: 800, height: 844 });
  await expect(page.getByTestId('settings-menu')).toBeHidden();
  await expect(page.getByTestId('settings-menu-open')).toBeVisible();
  await expect(page.getByTestId('appearance-settings')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.getByTestId('settings-menu')).toBeVisible();
  await expect(page.getByTestId('settings-menu-open')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
});

test.describe('responsive repository settings plugins', () => {
  test.use({ assets: 'synced' });

  test('keeps the MCP repository page within phone and tablet viewports', async ({ page, cockpit }) => {
    const workspaceId = cockpit.workspaces[0]!.id;
    await page.setViewportSize({ width: 390, height: 844 });
    // MCP repository settings moved under the Plugins page for local:mcp once the catalog supplies packageTiers.
    await page.route('**/api/plugins/marketplace/catalog', (route) =>
      route.fulfill({ json: { layers: [], packageTiers: { '@agimon-ai/po-mcp': 'default' } } }),
    );
    await page.goto(`${cockpit.url}/settings/repository-mcp?workspace=${encodeURIComponent(workspaceId)}`);
    await expect(page).toHaveURL(
      (url) =>
        decodeURIComponent(url.pathname) === '/plugins/local:mcp' &&
        url.searchParams.get('workspace') === workspaceId &&
        url.hash === '#settings',
    );

    await expect(page.getByTestId('mcp-repository-settings')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    await page.setViewportSize({ width: 800, height: 844 });
    await expect(page.getByTestId('mcp-repository-settings')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
  });
});

test.describe('composer actions', () => {
  // Advanced keeps the Queue button visible inline in the composer bar.
  test.use({ assets: 'synced', template: 'po-template-advanced' });

  test('places manual voice before queue and disables it during autonomous voice', async ({ page, cockpit }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    registerVoice(cockpit);

    const voice = page.getByTestId('composer-voice-action');
    const queue = page.getByTestId('composer-queue');
    await expect(voice).toBeVisible();
    await expect(voice).toHaveAttribute('aria-label', 'start voice recording');
    const voiceBox = await voice.evaluate((element) => {
      const { x, width } = element.getBoundingClientRect();
      return { x, width };
    });
    const queueBox = await queue.evaluate((element) => {
      const { x } = element.getBoundingClientRect();
      return { x };
    });
    expect(voiceBox.x + voiceBox.width).toBeLessThanOrEqual(queueBox.x);

    cockpit.session.emit({
      type: 'extension_ui_request',
      id: 'voice-listening',
      method: 'setStatus',
      statusKey: 'po-voice',
      statusText: 'voice auto: listening',
    });
    await expect(voice).toHaveAttribute('data-voice-mode', 'auto');
    await expect(voice).toHaveAttribute('data-voice-phase', 'blocked');
    await expect(voice).toBeDisabled();
    await expect(voice).toHaveAttribute('aria-label', 'listening');

    await page.setViewportSize({ width: 900, height: 844 });
    await expect(voice).toBeVisible();
  });
});
