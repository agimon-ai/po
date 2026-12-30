import { expect, test } from '../support/cockpit';
import { mockManualVoice, registerVoice } from './manualVoice.helpers';
import {
  activate,
  cast,
  ELEGANT,
  openConversation,
  openTemplates,
  OUTBACK,
  trackCamp,
  watchTravel,
  withoutGraphics,
} from './outback.helpers';

test.use({
  assets: 'synced',
  launchOptions: { args: ['--enable-unsafe-swiftshader'] },
  sessionCount: cast.length,
  // A raw array of objects is interpreted as a Playwright fixture tuple.
  sessionProfiles: async ({ sessionCount }, use) => use(cast.slice(0, sessionCount)),
});

test('a browser without WebGL2 cannot select Outback but can keep using Elegant', async ({ page, cockpit }) => {
  await withoutGraphics(page);
  await openTemplates(page, cockpit);
  const option = page.getByTestId('template-' + OUTBACK);
  await expect(page.getByRole('button', { name: 'Check compatibility' })).toHaveCount(0);
  await option.click();
  await expect(page.getByTestId('template-settings')).toContainText('WebGL2 is unavailable');
  await expect(page.getByTestId('template-save')).toHaveCount(0);
  await expect(page.getByTestId('template-' + ELEGANT)).toBeEnabled();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test.describe('Outback at ' + viewport.width, () => {
    test.use({ viewport, hasTouch: viewport.width === 390 });
    // Software WebGL at desktop resolution can take several seconds per frame.
    // Allow the whole journey to finish without relaxing individual assertions.
    test.describe.configure({ timeout: viewport.width === 1440 ? 120000 : 60000 });
    test('checks compatibility, isolates fallback and rolls back after reload', async ({ page, cockpit, context }) => {
      const app = await activate(page, cockpit);
      const other = await context.newPage();
      await withoutGraphics(other);
      await other.goto(cockpit.sessionUrl);
      await expect(other.locator('[data-template]')).toHaveAttribute('data-template', ELEGANT);
      await other.close();
      // Start with the conversation, not the fixture's pre-opened activity drawer.
      await page.evaluate(() => localStorage.setItem('po.web.dock', 'closed'));
      await page.goto(cockpit.sessionUrl);
      await expect(app).toHaveAttribute('data-template', OUTBACK);
      await openTemplates(page, cockpit);
      await page.getByTestId('template-' + ELEGANT).click();
      await expect(app).toHaveAttribute('data-template', ELEGANT);
      await page.reload();
      await expect(app).toHaveAttribute('data-template', ELEGANT);
    });

    test('hands-free voice is separate from dictation and waits for confirmation', async ({
      page,
      cockpit,
    }, testInfo) => {
      const { composer, dock, chat } = await openConversation(page, cockpit);
      registerVoice(cockpit);
      await composer.fill('Unsent');
      const waveform = dock.getByRole('button', { name: 'Hands-free voice' });
      await expect(waveform).toBeInViewport();
      await waveform.click();
      await expect(page.getByRole('button', { name: 'Live', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Daily Work', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Start Daily Work' })).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath('hands-free-confirm.png') });
      await page.keyboard.press('Escape');
      await expect(composer).toHaveValue('Unsent');
      await chat.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(page.getByTestId('composer-voice-action')).toBeHidden();
      await waveform.click();
      await expect(page.getByText('No session selected')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('hands-free-camp.png') });
    });

    test('dictation stays in the session and never starts hands-free voice', async ({ page, cockpit }, testInfo) => {
      const requests = await mockManualVoice(page);
      const { chat, composer, dock, recipient } = await openConversation(page, cockpit);
      registerVoice(cockpit);
      const mic = page.getByTestId('composer-voice-action');
      await expect(mic).toHaveCount(1);
      await expect(chat.getByTestId('composer-voice-action')).toBeInViewport();
      await expect(dock.getByTestId('composer-voice-action')).toHaveCount(0);
      const micBox = await mic.boundingBox();
      const nameBox = await recipient.boundingBox();
      expect(micBox!.x + micBox!.width).toBeLessThanOrEqual(nameBox!.x + 1);
      await composer.fill('existing draft');
      await composer.press('Home');
      await mic.click();
      await expect(mic).toHaveAttribute('data-voice-phase', 'recording');
      await mic.click();
      await expect(composer).toHaveValue('dictated text existing draft');
      expect(requests).toHaveLength(1);
      expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath('dictation-footer.png') });
    });

    test('keyboard Actions, Tools and expansion preserve the mounted draft', async ({ page, cockpit }, testInfo) => {
      const { composer, chat, recipient } = await openConversation(page, cockpit);
      await expect(chat).toHaveAttribute('data-mode', 'Stream');
      await expect(chat).toBeFocused();
      await composer.fill('Keep this draft');
      await page.screenshot({ path: testInfo.outputPath('outback-chat.png') });
      await expect(chat).toHaveAttribute('data-mode', 'Play');
      await expect(recipient).toBeInViewport();
      const actions = chat.getByRole('button', { name: 'Actions', exact: true });
      const input = await composer.elementHandle();
      await actions.press('Enter');
      await expect(actions).toHaveAttribute('aria-expanded', 'true');
      await expect(chat.locator('header')).toBeHidden();
      await expect(page.getByTestId('composer-attach-row')).toBeInViewport();
      await expect(recipient).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath('outback-actions.png') });
      await page.keyboard.press('Escape');
      await expect(actions).toHaveAttribute('aria-expanded', 'false');
      await expect(actions).toBeFocused();
      await expect(composer).toHaveValue('Keep this draft');
      await chat.getByRole('button', { name: 'Tools', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.getByTestId('activity-scroll')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
      await expect(composer).toHaveValue('Keep this draft');
      await chat.getByRole('button', { name: 'Expand', exact: true }).click();
      await expect(actions).toBeHidden();
      await expect(composer).toHaveValue('Keep this draft');
      await chat.getByRole('button', { name: 'Collapse', exact: true }).click();
      await expect(actions).toBeVisible();
      expect(await composer.evaluate((field, original) => field === original, input)).toBe(true);
      await input.dispose();
      await expect(composer).toHaveValue('Keep this draft');
    });

    test('graphics recovery retains the draft and restores camp actors', async ({ page, cockpit }, testInfo) => {
      const { canvas, composer, chat } = await openConversation(page, cockpit);
      await composer.fill('Keep this draft');
      await expect(canvas).toBeAttached();
      await canvas.evaluate((element: HTMLCanvasElement) => {
        const extension = element.getContext('webgl2')?.getExtension('WEBGL_lose_context');
        if (!extension) throw new Error('Cannot simulate graphics loss');
        extension.loseContext();
      });
      await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
      await expect(composer).toHaveValue('Keep this draft');
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeHidden();
      await expect(composer).toHaveValue('Keep this draft');
      await chat.getByRole('button', { name: 'Close', exact: true }).click();
      const actors = page.locator('button[data-studio-session]');
      await expect(actors).toHaveCount(cast.length);
      await page.screenshot({ path: testInfo.outputPath('outback-camp.png') });
      for (const member of cast) {
        const button = actors.filter({ hasText: member.name });
        await expect(button).toBeVisible();
        // Label portraits are allowed, but a fallback image must not replace the 3D actor.
        await expect(button.locator('[data-profile] img')).toHaveCount(0);
      }
      await expect(canvas).toBeVisible();
      await expect
        .poll(() => canvas.evaluate((el: HTMLCanvasElement) => el.getContext('webgl2')?.isContextLost()))
        .toBe(false);
    });

    test('Home, actor selection and browser history retain camp and per-session drafts', async ({
      page,
      cockpit,
    }, testInfo) => {
      const { composer, chat, recipient } = await openConversation(page, cockpit);
      await composer.fill('Keep this draft');
      const sameCamp = await trackCamp(page);
      await chat.getByRole('button', { name: 'Close', exact: true }).click();
      const actors = page.locator('button[data-studio-session]');
      await expect(actors).toHaveCount(cast.length);
      const home = page.getByRole('navigation', { name: 'Camp' }).getByRole('button', { name: 'Home' });
      await home.click();
      const back = page.getByRole('button', { name: 'Back to camp' });
      await expect(back).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath('outback-home.png') });
      await back.click();
      await expect(home).toBeFocused();
      await sameCamp();
      await actors.filter({ hasText: 'Mira' }).click();
      await expect(page).toHaveURL(/session\/s2$/);
      await expect(composer).not.toHaveValue('Keep this draft');
      await expect(recipient).toContainText('Mira');
      await sameCamp();
      await page.goBack();
      await expect(actors.filter({ hasText: 'Mira' })).toBeVisible();
      await expect(composer).toBeHidden();
      await sameCamp();
      await page.goForward();
      await expect(page).toHaveURL(/session\/s2$/);
      await expect(composer).toBeVisible();
      await expect(recipient).toContainText('Mira');
      await page.keyboard.press('Escape');
      await expect(composer).toBeHidden();
      const original = page.locator('button[data-studio-session="s1"]');
      await expect(original).toContainText('Po');
      await original.click();
      await expect(composer).toHaveValue('Keep this draft');
      await expect(recipient).toContainText('Po');
      await sameCamp();
    });

    test('Space and Calendar isolate the camp and preserve the session draft', async ({ page, cockpit }) => {
      const { composer, dock, stage } = await openConversation(page, cockpit);
      await composer.fill('Po draft');
      const sameCamp = await trackCamp(page);
      for (const name of ['Home', 'Calendar', 'Space', 'Sessions', 'New session', 'Settings']) {
        await expect(dock.getByRole('button', { name, exact: true })).toBeInViewport();
      }
      await expect(dock.getByRole('button', { name: 'Apps', exact: true })).toHaveCount(0);
      for (const name of ['Space', 'Calendar']) {
        await dock.getByRole('button', { name, exact: true }).click();
        const panel = page.locator('[data-outback-window="' + name.toLowerCase() + '"]');
        await expect(panel).toHaveAccessibleName(name);
        await expect(panel.locator('header').first().getByRole('button')).toHaveCount(1);
        await expect(page.locator('[data-outback-page-bar]')).toHaveCount(0);
        await expect(page.getByTestId('mobile-sessions-open')).toHaveCount(0);
        const content = panel.getByTestId('plugin-page-' + name.toLowerCase());
        await expect(content).toBeVisible();
        await expect(stage.locator('xpath=ancestor::*[@inert]')).toHaveCount(1);
        await expect(panel).toBeInViewport({ ratio: 1 });
        const header = panel.locator('header').first();
        await expect
          .poll(async () => {
            const [bar, body] = await Promise.all([header.boundingBox(), content.boundingBox()]);
            return !!bar && !!body && body.y >= bar.y + bar.height;
          })
          .toBe(true);
        await page.screenshot({ path: test.info().outputPath(name + '.png'), animations: 'disabled' });
        if (name === 'Calendar') await page.goBack();
        else await panel.getByRole('button', { name: 'Back to session', exact: true }).click();
        await expect(panel).toHaveCount(0);
        await expect(stage.locator('xpath=ancestor::*[@inert]')).toHaveCount(0);
        await expect(stage).toBeVisible();
        await expect(composer).toHaveValue('Po draft');
        await sameCamp();
      }
    });

    test('Sessions travels Po to Mira to Tuck without moving the dock or sharing drafts', async ({ page, cockpit }) => {
      const { composer, chat, dock, recipient, stage } = await openConversation(page, cockpit);
      await composer.fill('Po draft');
      const sameCamp = await trackCamp(page);
      const sessions = dock.getByRole('button', { name: 'Sessions', exact: true });
      const compass = page.getByRole('button', { name: 'Camera options' });
      await expect(compass).toBeInViewport();
      const origin = [await sessions.boundingBox(), await compass.boundingBox()];
      const roster = page.getByRole('dialog', { name: 'Sessions' });
      const search = roster.getByLabel('Search sessions');
      for (const [id, name] of [
        ['s2', 'Mira'],
        ['s3', 'Tuck'],
        ['s1', 'Po'],
      ] as const) {
        await expect(stage).toHaveAttribute('data-traveling', 'false');
        if (viewport.width === 390) await sessions.tap();
        else await sessions.press('Enter');
        await search.fill(name);
        if (id === 's2') {
          await roster
            .getByRole('button', { name: /^Actions for / })
            .first()
            .click();
          await page.getByRole('menuitem', { name: 'Remove', exact: true }).click();
          const confirmation = page.getByRole('dialog', { name: /^Remove / });
          await expect(confirmation).toBeVisible();
          expect(
            await confirmation.evaluate((node) => parseFloat(getComputedStyle(node).paddingLeft)),
          ).toBeGreaterThanOrEqual(16);
          await page.screenshot({ path: test.info().outputPath('remove.png'), animations: 'disabled' });
          await confirmation.getByRole('button', { name: 'Cancel' }).click();
          await expect(confirmation).toBeHidden();
        }
        const travel = await watchTravel(stage);
        await roster
          .getByRole('button')
          .filter({ has: page.getByText(name, { exact: true }) })
          .click();
        await expect(roster).toBeHidden();
        await expect(page).toHaveURL(new RegExp('/session/' + id + '$'));
        await expect(recipient).toContainText(name);
        await expect(chat).toHaveAccessibleName(new RegExp('Conversation with .*' + name));
        await expect(stage.locator('button[data-studio-session="' + id + '"]')).toHaveAttribute('aria-current', 'true');
        await expect(composer).toHaveValue(id === 's1' ? 'Po draft' : '');
        await composer.fill(name + ' draft');
        await expect(recipient).toBeInViewport();
        await expect.poll(() => travel.evaluate(({ poses }) => poses.size)).toBeGreaterThan(1);
        await expect(stage).toHaveAttribute('data-traveling', 'false');
        await travel.evaluate(({ observer }) => observer.disconnect());
        await travel.dispose();
        await sameCamp();
        expect([await sessions.boundingBox(), await compass.boundingBox()]).toEqual(origin);
      }
    });

    test('Sessions cancellation and workspace Activity return to the right caller', async ({ page, cockpit }) => {
      const { dock, chat, composer } = await openConversation(page, cockpit);
      await composer.fill('Stay with Po');
      const sessions = dock.getByRole('button', { name: 'Sessions' });
      await sessions.press('Enter');
      const roster = page.getByRole('dialog', { name: 'Sessions' });
      await roster.getByLabel('Search sessions').fill('missing-person');
      await expect(roster.getByText('No matching sessions.')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(sessions).toBeFocused();
      await expect(composer).toHaveValue('Stay with Po');
      await sessions.click();
      const activity = roster.getByRole('button', { name: 'Activity', exact: true });
      await activity.click();
      const monitor = page.getByRole('dialog', { name: 'Workspace monitor' });
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(monitor).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(composer).toHaveValue('Stay with Po');
      await chat.getByRole('button', { name: 'Close', exact: true }).click();
      await sessions.click();
      await activity.click();
      await expect(monitor).toBeVisible();
      await monitor.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(sessions).toBeFocused();
    });
    test.describe('eight occupied stations', () => {
      test.use({
        sessionCount: 8,
        reducedMotion: 'reduce',
        sessionProfiles: async ({ sessionCount }, use) => use([...cast, ...cast.slice(0, sessionCount - cast.length)]),
      });
      test('fits the cast, rotates by keyboard and disambiguates duplicate recipients without travel', async ({
        page,
        cockpit,
      }) => {
        const { stage, chat, recipient } = await openConversation(page, cockpit);
        await expect(recipient).toContainText('s1');
        await chat.getByRole('button', { name: 'Close', exact: true }).click();
        const actors = stage.locator('button[data-studio-session]');
        await expect(actors).toHaveCount(8);
        for (const actor of await actors.all()) await expect(actor).toBeInViewport({ ratio: 1 });
        const north = stage.getByRole('button', { name: 'Camera options' });
        await north.click();
        await stage.getByRole('button', { name: 'Focus', exact: true }).click();
        const originalX = Number(await stage.getAttribute('data-ox'));
        await north.press('ArrowRight');
        await expect.poll(async () => Number(await stage.getAttribute('data-ox'))).toBeLessThan(originalX);
        await north.press('Shift+ArrowRight');
        await expect.poll(async () => Number(await stage.getAttribute('data-bearing'))).toBeCloseTo(15);
        await north.click();
        await stage.getByRole('button', { name: 'Focus', exact: true }).click();
        await expect.poll(async () => Number(await stage.getAttribute('data-bearing'))).toBeCloseTo(0);
        const travel = await watchTravel(stage);
        await stage.locator('button[data-studio-session="s6"]').press('Enter');
        await expect(page).toHaveURL(/session\/s6$/);
        await expect(recipient).toContainText('s6');
        await expect(stage).toHaveAttribute('data-traveling', 'false');
        expect(await travel.evaluate(({ poses }) => poses.size)).toBe(0);
      });
    });
  });
}
