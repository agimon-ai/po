import fs from 'node:fs';
import path from 'node:path';

import type { Page } from '@playwright/test';

import { expect, test } from '../support/cockpit';

const ADVANCED = 'po-template-advanced';
const ELEGANT = 'po-template-elegant';

// Elegant is the default now; these specs start from a workspace configured for Advanced and switch from there.
test.use({ assets: 'synced', template: ADVANCED });

interface TemplateStartupHistory {
  templates: string[];
  diagnostics: string[];
}

async function recordTemplateStartup(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const history: TemplateStartupHistory = { templates: [], diagnostics: [] };
    (window as unknown as { templateStartupHistory: TemplateStartupHistory }).templateStartupHistory = history;
    new MutationObserver(() => {
      const template = document.querySelector('[data-template]')?.getAttribute('data-template');
      if (template && template !== 'loading' && history.templates.at(-1) !== template) history.templates.push(template);
      const diagnostic = document.querySelector('[data-testid="template-diagnostic"]')?.textContent;
      if (diagnostic && history.diagnostics.at(-1) !== diagnostic) history.diagnostics.push(diagnostic);
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-template'] });
  });
}

async function expectFirstTemplate(page: Page, id: string): Promise<void> {
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', id);
  expect(
    await page.evaluate(
      () => (window as unknown as { templateStartupHistory: TemplateStartupHistory }).templateStartupHistory,
    ),
  ).toEqual({ templates: [id], diagnostics: [] });
}
async function openAppearance(page: Page): Promise<void> {
  const settingsOpen = page.getByTestId('settings-open');
  const mobileSessionsOpen = page.getByTestId('mobile-sessions-open');
  await expect(settingsOpen.or(mobileSessionsOpen).filter({ visible: true }).first()).toBeVisible();
  if (!(await settingsOpen.isVisible())) {
    await mobileSessionsOpen.click();
  }
  await settingsOpen.click();
  await page.getByTestId('settings-section-appearance').click();
  await showTemplates(page);
}

/** Appearance opens on its Theme tab; the layout choices live on the Template tab. */
async function showTemplates(page: Page): Promise<void> {
  await page.getByTestId('appearance-tab-template').click();
  await expect(page.getByTestId('template-settings')).toBeVisible();
}

async function saveChoice(page: Page, id: string, verifySelection = true): Promise<void> {
  await showTemplates(page);
  await page.getByTestId(`template-${id}`).click();
  if (verifySelection) await expect(page.locator('[data-template]')).toHaveAttribute('data-template', id);
  await expect(page.getByTestId('template-save-error')).toBeHidden();
}

/** Observe inserted loading nodes too, so a brief mount cannot hide behind a later settled DOM. */
async function recordNavigationLoading(page: Page): Promise<void> {
  await page.evaluate(() => {
    const history = { loading: 0 };
    (window as unknown as { templateNavigationHistory: typeof history }).templateNavigationHistory = history;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (
            node instanceof Element &&
            (node.matches('[data-testid="template-loading"]') || node.querySelector('[data-testid="template-loading"]'))
          )
            history.loading += 1;
    }).observe(document, { childList: true, subtree: true });
  });
}

async function expectNoNavigationLoading(page: Page): Promise<void> {
  await expect(page.getByTestId('template-loading')).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { templateNavigationHistory: { loading: number } }).templateNavigationHistory.loading,
    ),
  ).toBe(0);
}

async function leaveSettings(page: Page): Promise<void> {
  const back = page.getByTestId('settings-close');
  // Elegant returns to the previous section first, then to the original route.
  const href = await back.getAttribute('href');
  if (href?.startsWith('/settings/')) {
    await back.click();
    await expect(back).not.toHaveAttribute('href', /^\/settings\//);
  }
  await back.click();
  await expect(page.getByTestId('settings')).toBeHidden();
}

async function expectCenteredSettings(page: Page): Promise<void> {
  const pane = page.getByTestId('settings-content');
  await expect(pane).toBeVisible();
  const geometry = await pane.evaluate((element) => {
    const column = element.firstElementChild;
    if (!column) throw new Error('Settings reading column is missing');
    const outer = element.getBoundingClientRect();
    const inner = column.getBoundingClientRect();
    const style = getComputedStyle(element);
    const available = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    // Advanced and Elegant use the same max-w-5xl (64rem) reading column.
    const maxWidth = 64 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    return {
      offset: Math.abs(inner.x + inner.width / 2 - outer.x - element.clientLeft - element.clientWidth / 2),
      width: inner.width,
      expectedWidth: Math.min(available, maxWidth),
    };
  });
  expect(geometry.offset).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.width - geometry.expectedWidth)).toBeLessThanOrEqual(1);
}
test.describe('visible composition styles', () => {
  test.use({ workspaceCount: 2, viewport: { width: 1280, height: 800 } });
  for (const template of [ADVANCED, ELEGANT]) {
    test(`isolates host settings CSS to the launch app's workspace for ${template}`, async ({ page, cockpit }) => {
      // The server serves the app from the launch workspace, so only its CSS joins the global Settings view.
      // Each plugin ships its own stylesheet, so a mount owns one link per styled plugin.
      const launchMount = `link[data-po-plugin-mount="workspace:${cockpit.workspaces[0]!.id}"]`;
      const backgroundMount = `link[data-po-plugin-mount="workspace:${cockpit.workspaces[1]!.id}"]`;
      const expectMountMedia = async (selector: string, media: 'all' | 'not all'): Promise<void> => {
        await expect.poll(() => page.locator(selector).count()).toBeGreaterThan(0);
        await expect(page.locator(`${selector}:not([media="${media}"])`)).toHaveCount(0);
      };
      const expectScopedStyles = async (): Promise<void> => {
        await expect.poll(() => page.locator('link[data-po-plugin-mount="host"]').count()).toBeGreaterThan(0);
        await expect(page.locator('link[data-po-plugin-mount="host"]:not([media="all"])')).toHaveCount(0);
        await expectMountMedia(launchMount, 'all');
        await expectMountMedia(backgroundMount, 'not all');
      };
      await page.goto(`${cockpit.url}/settings/appearance`);
      await saveChoice(page, template);
      await page.getByTestId('settings-section-providers').click();
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      await expectScopedStyles();
      await page.getByTestId('provider-tab-connections').click();
      await expect(page.getByTestId('provider-list')).toHaveCSS('width', '960px');
      const header = page.getByRole('banner');
      const title = await header.getByRole('heading', { name: 'Settings', exact: true }).boundingBox();
      expect(title?.y).toBeGreaterThan(0);
      await expectCenteredSettings(page);

      await page.getByTestId('settings-scope').click();
      await page.locator('[data-testid^="settings-scope-workspace-"]').first().click();
      await expect(page.getByTestId('settings-scope')).toHaveAttribute('data-scope', 'workspace');
      await page.getByTestId('settings-menu').getByTestId('settings-section-repositories').click();
      // Each workspace is listed by name in the top bar dropdown; there is no second picker on the page.
      await expect(page.getByTestId('repository-workspace-picker')).toHaveCount(0);
      await page.getByTestId('settings-scope').click();
      await page.locator('[data-testid^="settings-scope-workspace-"]').nth(1).click();
      // Selecting the other workspace shows its CSS next to the launch app's own.
      await expectMountMedia(launchMount, 'all');
      await expectMountMedia(backgroundMount, 'all');
      await leaveSettings(page);
      // A direct Settings link returns to Home, not an arbitrary session.
      await expect(page.getByTestId('home-page')).toBeVisible();
      await page.goto(cockpit.sessionUrl);
      await expect(page.getByTestId('composer-input')).toBeVisible();
      await expect
        .poll(() => page.locator('link[data-po-plugin-mount^="session:"][media="all"]').count())
        .toBeGreaterThan(0);

      await page.goto(`${cockpit.url}/settings/providers`);
      await page.getByTestId('provider-tab-connections').click();
      await expect(page.getByTestId('provider-list')).toHaveCSS('width', '960px');
      await expectScopedStyles();
    });
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test.describe(`template navigation at ${viewport.width}px`, () => {
    // Keep s2 cold so the launch mount cannot satisfy the gated request from cache.
    test.use({ sessionCount: 2, viewport, isolatedSessionId: 's2' });

    test('reuses the workspace layout while the next session composition is pending', async ({ context, cockpit }) => {
      const page = await context.newPage();
      await page.goto(`${cockpit.url}/session/s1`);
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
      await page.getByTestId('composer-input').fill('draft for session one');
      if (viewport.width < 768) await page.getByTestId('mobile-sessions-open').click();
      const rail = await page.getByTestId('session-rail-panel').elementHandle();
      expect(rail).not.toBeNull();
      await recordNavigationLoading(page);
      const gate = cockpit.holdSessionComposition('s2');
      let requested = false;
      void gate.requested.then(() => {
        requested = true;
      });
      try {
        await page.getByTestId('session-open-s2').click();
        await expect.poll(() => requested).toBe(true);
        await expect(page.getByTestId('session-card-s2')).toHaveAttribute('data-active', 'true');
        await expect(page.getByTestId('composer-input')).toHaveValue('');
        expect(
          await rail!.evaluate(
            (element) =>
              element.isConnected && element === document.querySelector('[data-testid="session-rail-panel"]'),
          ),
        ).toBe(true);
        await expectNoNavigationLoading(page);
      } finally {
        gate.release();
      }
      await expect
        .poll(() => page.locator('link[data-po-plugin-composition]').count())
        .toBeGreaterThan(cockpit.pluginStyleCount);
      expect(await rail!.evaluate((element) => element.isConnected)).toBe(true);
      if (viewport.width < 768) await page.getByTestId('mobile-sessions-open').click();
      await page.getByTestId('session-open-s1').click();
      await expect(page.getByTestId('composer-input')).toHaveValue('draft for session one');
      expect(await rail!.evaluate((element) => element.isConnected)).toBe(true);
      await expectNoNavigationLoading(page);
    });
  });
}

test.describe('workspace template navigation', () => {
  test.use({ sessionCount: 2, workspaceCount: 2 });

  test('keeps the host template across workspace selection and ignores a repository template', async ({
    context,
    cockpit,
  }) => {
    const destination = cockpit.workspaces[1]!;
    fs.mkdirSync(path.join(destination.root, '.po'), { recursive: true });
    fs.writeFileSync(path.join(destination.root, '.po', 'config.yaml'), `web:\n  template: ${ELEGANT}\n`);
    const page = await context.newPage();
    await recordTemplateStartup(page);
    await page.goto(`${cockpit.url}/session/s1`);
    await expectFirstTemplate(page, ADVANCED);
    const rail = await page.getByTestId('session-rail-panel').elementHandle();
    await recordNavigationLoading(page);
    await page.getByTestId('session-open-s2').click();
    await expect(page.getByTestId('session-card-s2')).toHaveAttribute('data-active', 'true');
    expect(await rail!.evaluate((element) => element.isConnected)).toBe(true);
    await expectNoNavigationLoading(page);
    await expectFirstTemplate(page, ADVANCED);
    await openAppearance(page);
    await expect(page.getByTestId('template-scope')).toHaveCount(0);
    await expect(page.getByTestId('template-' + ADVANCED)).toHaveAttribute('data-selected', 'true');
    await expect(page.getByTestId('template-' + ELEGANT)).not.toHaveAttribute('data-selected', 'true');
    await expect(page.getByTestId('template-origin')).toContainText('Currently using Advanced');
    await expectFirstTemplate(page, ADVANCED);
    await page.getByTestId('settings-close').click();
    await expectFirstTemplate(page, ADVANCED);
    await expectNoNavigationLoading(page);
  });

  test('returns to the session Settings was opened from', async ({ page, cockpit }) => {
    await page.goto(`${cockpit.url}/session/s1`);
    await page.getByTestId('session-open-s2').click();
    await expect(page.getByTestId('session-card-s2')).toHaveAttribute('data-active', 'true');
    await openAppearance(page);
    await page.getByTestId('settings-close').click();
    await expect(page).toHaveURL(/\/session\/s2$/);
    await expect(page.getByTestId('session-card-s2')).toHaveAttribute('data-active', 'true');
  });
});

test.describe('session rail scroll', () => {
  test.use({ sessionCount: 8, viewport: { width: 1280, height: 480 } });

  test('reveals the selected session after refresh without focusing its row', async ({ page, cockpit }) => {
    await page.goto(`${cockpit.url}/session/s8`);
    const rail = page.getByTestId('session-rail-panel');
    const selected = page.getByTestId('session-card-s8');
    await expect(selected).toHaveAttribute('data-active', 'true');
    await expect(selected).toBeInViewport({ ratio: 1 });
    await rail.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(selected).not.toBeInViewport();

    await page.reload();
    await expect(selected).toHaveAttribute('data-active', 'true');
    await expect(selected).toBeInViewport({ ratio: 1 });
    expect(await rail.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect(page.getByTestId('session-open-s8')).not.toBeFocused();
  });
  test('keeps the rail position when selecting another session', async ({ page, cockpit }) => {
    await page.goto(`${cockpit.url}/session/s1`);
    await cockpit.session.waitForAttach();
    const rail = page.getByTestId('session-rail-panel');
    const target = page.getByTestId('session-open-s8');
    await target.scrollIntoViewIfNeeded();
    const scrollTop = await rail.evaluate((element) => element.scrollTop);
    expect(scrollTop).toBeGreaterThan(0);

    await target.click();
    await expect(page.getByTestId('session-card-s8')).toHaveAttribute('data-active', 'true');
    expect(await rail.evaluate((element) => element.scrollTop)).toBeCloseTo(scrollTop, 0);
  });
});

test('changes packages without losing a draft or attachment, and persists the default', async ({
  page,
  cockpit,
}, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('po.web.elegant.rail', 'closed'));
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
  await page.getByTestId('composer-attach').click();
  await page
    .getByTestId('composer-file-input')
    .setInputFiles({ name: 'retained.txt', mimeType: 'text/plain', buffer: Buffer.from('Keep this attachment') });
  await expect(page.getByTestId('composer-attachments')).toContainText('retained.txt');
  await page.getByTestId('composer-input').fill('Keep this draft across templates');
  await page.screenshot({ path: testInfo.outputPath('advanced.png') });
  await openAppearance(page);
  await saveChoice(page, ELEGANT);
  await leaveSettings(page);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  await expect(page.getByTestId('composer-input')).toHaveValue('Keep this draft across templates');
  await expect(page.getByTestId('composer-attachments')).toContainText('retained.txt');
  // Test transient drawers at the overlay breakpoint, not the pinned desktop rail.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('session-rail-panel')).toBeHidden();
  await page.getByTestId('mobile-sessions-open').click();
  await expect(page.getByTestId('session-rail-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('session-rail-panel')).toBeHidden();
  await expect(page.getByTestId('mobile-sessions-open')).toBeFocused();
  await page.getByTestId('mobile-activity-open').click();
  const activity = page.getByTestId('activity-sheet');
  await expect(activity).toBeVisible();
  await expect(page.getByTestId('activity-close')).toBeInViewport();
  await page.keyboard.press('Escape');
  // The fixed-width contents stay mounted inside the collapsed, inert sheet.
  await expect(activity).toBeHidden();
  await expect(activity).toHaveAttribute('inert', '');
  await expect(page.getByTestId('activity-close')).not.toBeInViewport();
  await expect(page.getByTestId('mobile-activity-open')).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('elegant.png') });
  await page.reload();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'po-one-light');
});

test('saves the host default and restores the automatic fallback', async ({ page, cockpit }) => {
  const repositoryConfig = path.join(cockpit.workspaces[0]!.root, '.po', 'config.yaml');
  const readRepositoryConfig = () => (fs.existsSync(repositoryConfig) ? fs.readFileSync(repositoryConfig, 'utf8') : '');
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await openAppearance(page);
  await expect(page.getByTestId('template-scope')).toHaveCount(0);
  await saveChoice(page, ELEGANT);
  expect(fs.readFileSync(cockpit.hostConfigFile, 'utf8')).toContain(`template: ${ELEGANT}`);
  expect(readRepositoryConfig()).not.toContain('template:');
  await leaveSettings(page);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  await openAppearance(page);
  await expect(page.getByTestId('template-inherit')).toHaveCount(0);
  await saveChoice(page, ADVANCED);
  await expect.poll(() => fs.readFileSync(cockpit.hostConfigFile, 'utf8')).toContain(`template: ${ADVANCED}`);
  expect(readRepositoryConfig()).not.toContain('template:');
});

test('keeps an unavailable configured identifier and falls back without locking out Settings', async ({
  page,
  cockpit,
}) => {
  const file = cockpit.hostConfigFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'web:\n  template: no-longer-installed\n');
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  await expect(page.getByTestId('template-diagnostic')).toContainText('no-longer-installed');
  expect(fs.readFileSync(file, 'utf8')).toContain('no-longer-installed');
  await openAppearance(page);
  await saveChoice(page, ELEGANT);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
});

test('discovers an independent dashboard without injecting host pages or panels', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await openAppearance(page);
  await saveChoice(page, 'independent-reader');
  await expect(page.getByTestId('independent-template')).toBeVisible();
  // The fixture is a bundle built before the rename (its host contributions sit under `host:`), so it only
  // appears here through the read alias. The server mounts the launch workspace, so that variant renders.
  await expect(page.getByTestId('independent-template')).toHaveAttribute('data-template-scope', 'workspace');
  await expect(page.getByTestId('appearance-settings')).toBeVisible();
  await page.getByTestId('settings-close').click();
  await expect(page.getByTestId('composer-input')).toHaveCount(1);
  await expect(page.getByTestId('independent-template')).toBeVisible();
  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await expect(page.getByTestId('session-rail-panel')).toHaveCount(0);
  await expect(page.getByTestId('activity-dock')).toHaveCount(0);
});

test('uses the backend mount for a same-id template', async ({ page, cockpit }) => {
  await page.goto(`${cockpit.url}/settings/appearance`);
  await saveChoice(page, 'independent-reader');
  await expect(page.getByTestId('independent-template')).toHaveAttribute('data-template-scope', 'workspace');
  await page.getByTestId('independent-workspace-settings').click();
  await expect(page.getByTestId('independent-template')).toHaveAttribute('data-template-scope', 'workspace');
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', 'independent-reader');
});

test('recovers from a selected template render failure while retaining access to Settings', async ({
  page,
  cockpit,
}) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await openAppearance(page);
  await saveChoice(page, 'broken-reader', false);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
  await expect(page.getByTestId('template-diagnostic')).toContainText('broken-reader');
  await expect(page.getByTestId('template-settings')).toBeVisible();
  await saveChoice(page, ELEGANT);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
});

test('uses Advanced for global Settings by default, including a cold appearance reload', async ({
  context,
  cockpit,
}) => {
  const page = await context.newPage();
  await recordTemplateStartup(page);
  await page.goto(`${cockpit.url}/settings/providers`, { waitUntil: 'domcontentloaded' });
  await expectFirstTemplate(page, ADVANCED);
  await expect(page.getByTestId('session-rail-panel')).toHaveCount(0);
  await expect(page.getByTestId('mobile-sessions-open')).toHaveCount(0);
  await page.getByTestId('settings-section-appearance').click();
  await showTemplates(page);
  await expect(page.getByTestId(`template-${ADVANCED}`)).toBeVisible();
  await expectFirstTemplate(page, ADVANCED);
  await page.reload();
  await expectFirstTemplate(page, ADVANCED);
  await expect(page.getByTestId('session-rail-panel')).toHaveCount(0);
});

for (const template of [ADVANCED, ELEGANT]) {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    test(`settings use the full page without session navigation for ${template} at ${viewport.width}px`, async ({
      page,
      cockpit,
    }) => {
      const file = cockpit.hostConfigFile;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `web:\n  template: ${template}\n`);
      await page.setViewportSize(viewport);
      await page.goto(`${cockpit.url}/session/s1`);
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      await cockpit.session.waitForAttach();
      await page.getByTestId('composer-input').fill('Keep this draft while editing settings');
      if (!(await page.getByTestId('settings-open').isVisible())) {
        await page.getByTestId('mobile-sessions-open').click();
      }
      await page.getByTestId('settings-open').click();
      await expect(page.getByTestId('settings')).toBeVisible();
      await expect(page.getByTestId('session-rail-panel')).toHaveCount(0);
      await expect(page.getByTestId('mobile-sessions-open')).toHaveCount(0);
      await expect(page.getByTestId('settings-close')).toBeVisible();
      const bounds = await page.getByTestId('settings').boundingBox();
      expect(bounds?.x).toBe(0);
      expect(bounds?.width).toBe(viewport.width);
      await expect(page.getByRole('heading', { name: 'Settings', exact: true, level: 1 })).toBeVisible();
      // The sidebar is a sheet below lg, so assert the groups exist rather than that they are visible.
      await expect(page.getByTestId('settings-menu').getByTestId('settings-group-host')).toHaveCount(1);
      await expect(page.getByTestId('settings-menu').getByTestId('settings-group-browser')).toHaveCount(1);
      await expect(page.getByTestId('settings-menu').getByTestId('settings-group-workspace')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'AI', exact: true, level: 2 })).toBeVisible();
      await page.getByTestId('provider-tab-connections').click();
      const providerList = page.getByTestId('provider-list');
      // One quiet list of rows, not a card grid: each row lays out name and actions side by side.
      await expect(providerList.locator(':scope > li').first()).toHaveCSS('display', 'flex', { timeout: 30_000 });
      const providers = page.getByTestId('settings-menu').getByTestId('settings-section-providers');
      await expect(providers).toHaveAttribute('aria-current', 'page');
      // Labels are sentence case through ::first-letter, which only applies to a block.
      await expect(providers.locator('span').first()).toHaveCSS('display', 'block');
      await expectCenteredSettings(page);
      if (viewport.width < 1024) {
        await page.getByTestId('settings-menu-open').click();
        await page.getByTestId('settings-menu-sheet').getByTestId('settings-section-appearance').click();
      } else {
        await page.getByTestId('settings-menu').getByTestId('settings-section-appearance').click();
      }
      await expect(page.getByTestId('appearance-settings')).toBeVisible();
      await page.getByTestId('settings-scope').click();
      await page.locator('[data-testid^="settings-scope-workspace"]').first().click();
      await expect(page.getByTestId('settings-scope')).toHaveAttribute('data-scope', 'workspace');
      if (viewport.width < 1024) {
        await page.getByTestId('settings-menu-open').click();
        await page.getByTestId('settings-menu-sheet').getByTestId('settings-section-repositories').click();
      } else {
        await page.getByTestId('settings-menu').getByTestId('settings-section-repositories').click();
      }
      await expectCenteredSettings(page);
      await expect(page.getByTestId('session-rail-panel')).toHaveCount(0);
      await leaveSettings(page);
      await expect(page).toHaveURL(/\/session\/s1(?:[?#]|$)/);
      await expect(page.getByTestId('composer-input')).toHaveValue('Keep this draft while editing settings');
    });
  }
}
for (const template of [ADVANCED, ELEGANT]) {
  test(`first renders ${template} from compositions while scoped Settings configuration is pending`, async ({
    context,
    cockpit,
  }) => {
    // Use an unwrapped page so the fixture's interaction gate cannot conceal startup rendering.
    const page = await context.newPage();
    const file = cockpit.hostConfigFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `web:\n  template: ${template}\n`);
    await recordTemplateStartup(page);
    let releaseComposition!: () => void;
    let releaseConfiguration!: () => void;
    const compositionGate = new Promise<void>((resolve) => {
      releaseComposition = resolve;
    });
    const configurationGate = new Promise<void>((resolve) => {
      releaseConfiguration = resolve;
    });
    let compositionRequested = false;
    await page.route('**/api/compositions', async (route) => {
      compositionRequested = true;
      await compositionGate;
      await route.continue();
    });
    // Let the real shell verification finish before intercepting template discovery.
    await page.route('**/api/compositions', (route) => route.continue(), { times: 1 });
    await page.route(
      (url) => url.pathname.endsWith('/settings') && url.searchParams.has('key'),
      async (route) => {
        await configurationGate;
        await route.continue();
      },
    );
    try {
      await page.goto(cockpit.sessionUrl, { waitUntil: 'domcontentloaded' });
      await expect.poll(() => compositionRequested).toBe(true);
      await expect(page.getByTestId('template-loading')).toBeVisible();
      await expect(page.getByTestId('template-diagnostic')).toHaveCount(0);
      await expect(page.getByTestId('template-recovery')).toHaveCount(0);
      releaseComposition();
      await page
        .locator('link[data-po-plugin-composition]')
        .nth(cockpit.pluginStyleCount - 1)
        .waitFor({ state: 'attached' });
      await expectFirstTemplate(page, template);
      await expect(page.getByTestId('composer-input')).toBeVisible();
      await openAppearance(page);
      await expect(page.getByTestId('template-' + template)).toBeDisabled();
      await expectFirstTemplate(page, template);
      releaseConfiguration();
      await expect(page.getByTestId('template-' + template)).toBeEnabled();
      await expectFirstTemplate(page, template);
      await leaveSettings(page);
      await expect(page.getByTestId('composer-input')).toBeVisible();
      await page.reload();
      await expectFirstTemplate(page, template);
    } finally {
      releaseComposition();
      releaseConfiguration();
    }
  });
}

test.describe('cold session startup', () => {
  test.use({ isolatedSessionId: 's1' });
  for (const entry of ['landing', 'deep-link']) {
    test(`renders the launch template on ${entry} before the WS session snapshot arrives`, async ({
      context,
      cockpit,
    }) => {
      const page = await context.newPage();
      const configFile = cockpit.hostConfigFile;
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, `web:\n  template: ${ELEGANT}\n`);
      await recordTemplateStartup(page);
      let composition: ReturnType<typeof cockpit.holdSessionComposition> | undefined;
      let compositionRequested = false;
      // Hold the initial HTTP inventory too: it can populate the rail before WS delivers a snapshot.
      let releaseInventory!: () => void;
      const inventoryGate = new Promise<void>((resolve) => {
        releaseInventory = resolve;
      });
      await page.route(
        (url) => url.pathname.endsWith('/sessions'),
        async (route) => {
          await inventoryGate;
          await route.continue();
        },
      );
      const releaseSockets: Array<() => void> = [];
      await page.routeWebSocket(/.*/, (socket) => {
        const server = socket.connectToServer();
        const messages: Array<string | Buffer> = [];
        let held = true;
        server.onMessage((message) => {
          if (held) messages.push(message);
          else socket.send(message);
        });
        releaseSockets.push(() => {
          held = false;
          for (const message of messages.splice(0)) socket.send(message);
        });
      });
      try {
        await page.goto(entry === 'landing' ? cockpit.url : `${cockpit.url}/session/${cockpit.session.id}`);
        await page.locator('link[data-po-plugin-composition][media="all"]').first().waitFor({ state: 'attached' });
        await expect.poll(() => releaseSockets.length).toBeGreaterThan(0);
        await expectFirstTemplate(page, ELEGANT);
        await expect(page.getByTestId('template-loading')).toHaveCount(0);
        await expect(page.getByTestId('template-diagnostic')).toHaveCount(0);
        await expect(page.getByTestId('session-card-s1')).toHaveCount(0);
        await expect(page.getByTestId('welcome')).toHaveCount(0);
        // Hold only the isolated session manifest, never the launch workspace.
        composition = cockpit.holdSessionComposition(cockpit.session.id);
        void composition.requested.then(() => {
          compositionRequested = true;
        });
        releaseInventory();
        for (const release of releaseSockets) release();
        // Landing is Home: the snapshot does not pull the page into a session.
        if (entry === 'landing') {
          await expect(page.getByTestId('home-page')).toBeVisible();
          await expect(page).toHaveURL(`${cockpit.url}/`);
          return;
        }
        await expect(page).toHaveURL(/\/session\/s1$/);
        // The workspace app does not wait for the session's own composition either.
        await expect.poll(() => compositionRequested).toBe(true);
        await expectFirstTemplate(page, ELEGANT);
        composition.release();
        await expect(page.getByTestId('composer-input')).toBeEnabled();
      } finally {
        releaseInventory();
        for (const release of releaseSockets) release();
        composition?.release();
      }
    });
  }
});

test('retains the chosen template on reconnect and adopts changed launch config only on Settings Reload', async ({
  context,
  cockpit,
}) => {
  const page = await context.newPage();
  const closeSockets: Array<() => Promise<void>> = [];
  await page.routeWebSocket(/.*/, (socket) => {
    socket.connectToServer();
    closeSockets.push(() => socket.close());
  });
  await recordTemplateStartup(page);
  await page.goto(`${cockpit.url}/session/s1`);
  await expectFirstTemplate(page, ADVANCED);
  await expect(page.getByTestId('session-card-s1')).toBeVisible();
  const file = cockpit.hostConfigFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `web:\n  template: ${ELEGANT}\n`);
  const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/compositions');
  await Promise.all(closeSockets.splice(0).map((close) => close()));
  expect((await (await refreshed).json()).template).toEqual({
    id: ELEGANT,
    mount: { scope: 'workspace', workspaceId: cockpit.workspaces[0]!.id },
  });
  await expectFirstTemplate(page, ADVANCED);
  await openAppearance(page);
  await expect(page.getByTestId('template-' + ELEGANT)).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('template-origin')).toContainText('Currently using Advanced');
  await expectFirstTemplate(page, ADVANCED);
  await page.getByTestId('template-' + ELEGANT).click();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  await page.getByTestId('settings-close').click();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
});

test('reports composition bootstrap failure and retries without a stuck loading screen', async ({
  context,
  cockpit,
}) => {
  const page = await context.newPage();
  let failing = true;
  await page.route('**/api/compositions', async (route) => {
    if (failing) await route.fulfill({ status: 503, json: { error: 'Bootstrap temporarily unavailable' } });
    else await route.continue();
  });
  // Let the real shell verification finish before intercepting template discovery.
  await page.route('**/api/compositions', (route) => route.continue(), { times: 1 });
  await page.goto(`${cockpit.url}/settings/appearance`);
  await showTemplates(page);
  await expect(page.getByTestId('template-diagnostic')).toContainText('503');
  await expect(page.getByTestId('template-loading')).toHaveCount(0);
  await expect(page.getByTestId('template-diagnostic')).not.toContainText('No compatible');
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  failing = false;
  await page.getByRole('button', { name: 'Retry templates' }).click();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
  await expect(page.getByTestId('template-diagnostic')).toHaveCount(0);
});

test('keeps the template usable when Settings configuration fails and reloads the editor explicitly', async ({
  context,
  cockpit,
}) => {
  const page = await context.newPage();
  let failing = true;
  await page.route(
    (url) => url.pathname === '/api/settings' && url.searchParams.has('key'),
    async (route) => {
      if (failing) await route.fulfill({ status: 503, json: { error: 'Configuration temporarily unavailable' } });
      else await route.continue();
    },
  );
  await page.goto(`${cockpit.url}/settings/appearance`);
  await showTemplates(page);
  await expect(page.getByTestId('template-save-error')).toContainText('Configuration temporarily unavailable');
  await expect(page.getByTestId('template-loading')).toHaveCount(0);
  await expect(page.getByTestId('template-diagnostic')).toHaveCount(0);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
  failing = false;
  await page.getByTestId('template-reload').click();
  await expect(page.getByTestId('template-save-error')).toHaveCount(0);
  await expect(page.getByTestId('template-' + ADVANCED)).toBeEnabled();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
});

test('renders Elegant when composition bootstrap fails while template configuration is pending', async ({
  context,
  cockpit,
}) => {
  const page = await context.newPage();
  let releaseConfiguration!: () => void;
  const configurationGate = new Promise<void>((resolve) => {
    releaseConfiguration = resolve;
  });
  await page.route('**/api/compositions', (route) =>
    route.fulfill({ status: 503, json: { error: 'Composition temporarily unavailable' } }),
  );
  // Let the real shell verification finish before intercepting template discovery.
  await page.route('**/api/compositions', (route) => route.continue(), { times: 1 });
  await page.route(
    (url) => url.pathname.endsWith('/settings') && url.searchParams.has('key'),
    async (route) => {
      await configurationGate;
      await route.continue();
    },
  );
  try {
    await page.goto(`${cockpit.url}/settings/appearance`);
    await showTemplates(page);
    await expect(page.getByTestId('template-diagnostic')).toContainText('503');
    await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  } finally {
    releaseConfiguration();
  }
});

test('opens dashboard dialogs from shortcuts while the Elegant session drawer is closed', async ({ page, cockpit }) => {
  await page.addInitScript(() => localStorage.setItem('po.web.elegant.rail', 'closed'));
  await page.goto(cockpit.sessionUrl);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
  await openAppearance(page);
  await saveChoice(page, ELEGANT);
  await page.goto(cockpit.sessionUrl);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
  await expect(page.getByTestId('session-rail-panel')).toBeHidden();

  await page.keyboard.press('Control+t');
  await expect(page.getByTestId('new-session-dialog')).toBeVisible();
});

test('retains settings drafts and an admitted save across application replacement', async ({ page, cockpit }) => {
  await page.goto(`${cockpit.url}/settings/images`);
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
  await page.getByTestId('image-max-dimension').fill('1599');
  await page.getByTestId('settings-section-appearance').click();
  await saveChoice(page, ELEGANT);
  await page.getByTestId('settings-section-images').click();
  await expect(page.getByTestId('image-max-dimension')).toHaveValue('1599');

  let release!: () => void;
  let writes = 0;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/settings/images', async (route) => {
    if (route.request().method() === 'PUT') {
      writes += 1;
      await pending;
    }
    await route.continue();
  });
  try {
    await page.getByTestId('image-max-dimension-save').click();
    await expect.poll(() => writes).toBe(1);
    await page.getByTestId('settings-section-appearance').click();
    await saveChoice(page, ADVANCED);
    await page.getByTestId('settings-section-images').click();
    await expect(page.getByTestId('image-max-dimension')).toHaveValue('1599');
    await expect(page.getByTestId('image-max-dimension-save')).toBeDisabled();
    await expect(page.getByTestId('image-max-dimension')).toBeDisabled();
  } finally {
    release();
  }
  await expect(page.getByTestId('image-max-dimension')).toBeEnabled();
  await expect(page.getByTestId('image-settings-error')).toBeHidden();
  await expect(page.getByTestId('image-max-dimension')).toHaveValue('1599');
  expect(writes).toBe(1);
});

for (const theme of [
  { name: 'po-one-light', background: 'rgb(243, 233, 220)', text: 'rgb(53, 45, 38)' },
  { name: 'po-nord-dark', background: 'rgb(46, 52, 64)', text: 'rgb(216, 222, 233)' },
]) {
  test(`preserves ${theme.name} across complete dashboard replacements`, async ({ page, cockpit }, testInfo) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('composer-input').fill('Theme switching keeps this draft');
    await openAppearance(page);
    await page.getByTestId('appearance-tab-theme').click();
    await page.getByTestId(`theme-${theme.name}`).click();
    await leaveSettings(page);

    for (const [index, template] of [ADVANCED, ELEGANT, ADVANCED].entries()) {
      if ((await page.locator('[data-template]').getAttribute('data-template')) !== template) {
        await openAppearance(page);
        await saveChoice(page, template);
        await leaveSettings(page);
      }
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme.name);
      await expect(page.locator('body')).toHaveCSS('background-color', theme.background);
      await expect(page.locator('body')).toHaveCSS('color', theme.text);
      await expect(page.getByTestId('composer-input')).toHaveValue('Theme switching keeps this draft');
      if (template === ADVANCED) {
        await expect(page.locator('img[src="/favicon.svg"]')).toBeVisible();
        await expect
          .poll(() => page.locator('img[src="/favicon.svg"]').evaluate((image: HTMLImageElement) => image.naturalWidth))
          .toBeGreaterThan(0);
      }
      await page.screenshot({ path: testInfo.outputPath(`${index}-${template}-${theme.name}.png`) });
    }

    await page.reload();
    await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ADVANCED);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme.name);
    await expect(page.locator('body')).toHaveCSS('background-color', theme.background);
  });
}
