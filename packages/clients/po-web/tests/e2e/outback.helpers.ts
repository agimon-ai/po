import type { Locator, Page } from '@playwright/test';

import { type CockpitFixture, expect } from '../support/cockpit';

export const OUTBACK = 'po-template-3d';
export const ELEGANT = 'po-template-elegant';

export const cast = [
  { name: 'Po', profile: 'po' },
  { name: 'Mira', profile: 'sales-po' },
  { name: 'Tuck', profile: 'dev-po' },
  { name: 'Pip', profile: 'marketing-po' },
  { name: 'Moth', profile: 'personal-po' },
];

export async function withoutGraphics(page: Page) {
  await page.addInitScript(() => {
    const prototype = HTMLCanvasElement.prototype;
    prototype.getContext = new Proxy(prototype.getContext, {
      apply(target, canvas, args) {
        return args[0] === 'webgl2' ? null : Reflect.apply(target, canvas, args);
      },
    });
  });
}

export async function openTemplates(page: Page, cockpit: CockpitFixture) {
  await page.goto(cockpit.url + '/settings/appearance');
  await page.getByTestId('appearance-tab-template').click();
  await expect(page.getByTestId('template-settings')).toBeVisible();
}

export async function activate(page: Page, cockpit: CockpitFixture) {
  const app = page.locator('[data-template]');
  await openTemplates(page, cockpit);
  const option = page.getByTestId('template-' + OUTBACK);
  await expect(page.getByRole('button', { name: 'Check compatibility' })).toHaveCount(0);
  await expect(option).toBeEnabled();
  await option.click();
  await expect(app).toHaveAttribute('data-template', OUTBACK);
  return app;
}

export async function openConversation(page: Page, cockpit: CockpitFixture) {
  const app = await activate(page, cockpit);
  // Start with the conversation, not the fixture's pre-opened activity drawer.
  await page.evaluate(() => localStorage.setItem('po.web.dock', 'closed'));
  await page.goto(cockpit.sessionUrl);
  await expect(app).toHaveAttribute('data-template', OUTBACK);
  const composer = page.getByTestId('composer-input');
  const chat = page.locator('section[data-mode]').filter({ has: composer });
  const stage = page.locator('section[aria-label="Camp"]');
  const canvas = stage.locator('canvas');
  const dock = page.getByRole('navigation', { name: 'Camp' });
  const recipient = page.getByTestId('hud-recipient');
  await expect(recipient).toContainText('Po');
  await expect(recipient).toHaveAttribute('aria-live', 'polite');
  await expect(composer).toBeVisible();
  return { chat, composer, stage, canvas, dock, recipient };
}

// Holding browser objects catches document reloads as well as replacements inside the SPA.
export async function trackCamp(page: Page) {
  const canvas = page.locator('section[aria-label="Camp"] canvas');
  await expect(canvas).toBeVisible();
  const camp = await canvas.evaluateHandle((node: HTMLCanvasElement) => ({ node, gl: node.getContext('webgl2') }));
  return async () => {
    await expect(canvas).toBeInViewport();
    expect(
      await canvas.evaluate(
        (node: HTMLCanvasElement, original) =>
          node === original.node &&
          node.isConnected &&
          !!original.gl &&
          !original.gl.isContextLost() &&
          node.getContext('webgl2') === original.gl,
        camp,
      ),
    ).toBe(true);
  };
}

// Observe locally so slow WebGL frames or a busy Playwright worker cannot miss the glide.
export async function watchTravel(stage: Locator) {
  await expect(stage).toHaveAttribute('data-traveling', 'false');
  return stage.evaluateHandle((element) => {
    const poses = new Set<string>();
    const observer = new MutationObserver(() => {
      if (element.dataset.traveling === 'true') {
        const { ox, oy, scale, bearing } = element.dataset;
        poses.add(JSON.stringify([ox, oy, scale, bearing]));
      }
    });
    observer.observe(element, {
      attributes: true,
      attributeFilter: ['data-traveling', 'data-ox', 'data-oy', 'data-scale', 'data-bearing'],
    });
    return { poses, observer };
  });
}
