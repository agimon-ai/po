import { expect, test } from '../support/cockpit';

const COMMANDS = {
  type: 'response',
  command: 'get_commands',
  success: true,
  data: {
    commands: [
      { name: 'preset', description: 'pick a preset' },
      { name: 'mode', description: 'toggle modes' },
      { name: 'domains', description: 'switch the active domains' },
      { name: 'profile', description: 'select a profile' },
      { name: 'tools', description: 'open the tool inventory' },
    ],
  },
};

test.describe('with the packaged shell and synchronized session plugins', () => {
  test.use({ assets: 'packaged' });

  test('loads leader keys from the session composition', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');

    await expect(page.getByTestId('palette')).toBeVisible();
    await expect(page.locator('[data-testid^="palette-item-"][data-key="a"]')).toHaveCount(1);
    await expect(page.getByTestId('palette-count')).not.toHaveText('0');
  });

  test('slash searches the commands the session reports and runs one as a slash prompt', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await page.keyboard.press('/');
    await expect(page.getByTestId('palette-filter')).toBeFocused();
    await page.keyboard.type('dom');
    await expect(page.getByTestId('palette-count')).toHaveText('1');

    await page.getByTestId('palette-sub-domains').click();

    const sent = await cockpit.session.waitForCommand('prompt');
    expect(sent.message).toBe('/domains');
    await expect(page.getByTestId('palette')).toBeHidden();
  });

  test('enter runs the top search match', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('palette')).toBeVisible();
    await page.keyboard.press('/');
    await expect(page.getByTestId('palette-filter')).toBeFocused();
    await page.keyboard.type('pro');
    await expect(page.getByTestId('palette-count')).toHaveText('1');
    await page.keyboard.press('Enter');

    const sent = await cockpit.session.waitForCommand('prompt');
    expect(sent.message).toBe('/profile');
  });

  test('escape closes the palette, and space in an empty composer opens it', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('palette')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('palette')).toBeHidden();

    await page.getByTestId('composer-input').focus();
    await page.keyboard.press(' ');
    await expect(page.getByTestId('palette')).toBeVisible();
    await page.keyboard.press('Escape');

    // With a draft in progress, space is a space.
    await page.getByTestId('composer-input').fill('hello');
    await page.keyboard.press(' ');
    await expect(page.getByTestId('palette')).toBeHidden();
    await expect(page.getByTestId('composer-input')).toHaveValue('hello ');
  });
});

test.describe('with the synced bundle, whose plugins declare leader keys', () => {
  test.use({ assets: 'synced' });

  test('keys walk the plugin tree: SPC w l opens the workflow catalog over the session', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    // Root: the groups the installed plugins declared, sorted by key. The
    // bundle's plugin set decides how many sit between them, so only the
    // first and the workflows group are pinned.
    await expect(page.getByTestId('palette-item-0')).toHaveAttribute('data-key', 'a');
    await expect(page.locator('[data-testid^="palette-item-"][data-key="w"]')).toHaveCount(1);

    await page.keyboard.press('w');
    await expect(page.getByTestId('palette')).toHaveAttribute('data-path', 'w');
    await expect(page.getByTestId('palette-path')).toContainText('workflows');
    await expect(page.getByTestId('palette-item-0')).toHaveAttribute('data-key', 'l');
    await expect(page.locator('[data-testid^="palette-item-"][data-key="e"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="palette-item-"][data-key="r"]')).toHaveCount(0);

    // Backspace climbs, then the same key descends again.
    await page.keyboard.press('Backspace');
    await expect(page.getByTestId('palette')).toHaveAttribute('data-path', '');
    await page.keyboard.press('w');
    await page.keyboard.press('l');

    await expect(page.getByTestId('palette')).toBeHidden();
    await expect(page.getByTestId('workflow-launcher-dialog')).toBeVisible();
    await expect(page).toHaveURL(/\/session\/s1$/);
  });

  test('a mode toggle leaf with no catalog action falls back to /mode: SPC g e toggles goal mode', async ({
    page,
    cockpit,
  }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('palette')).toBeVisible();
    await expect(page.locator('[data-testid^="palette-item-"][data-key="g"]')).toHaveCount(1);
    await page.keyboard.press('g');
    await expect(page.getByTestId('palette')).toHaveAttribute('data-path', 'g');
    await page.keyboard.press('e');

    const sent = await cockpit.session.waitForCommand('prompt');
    expect(sent.message).toBe('/mode goal');
    await expect(page.getByTestId('palette')).toBeHidden();
  });

  test('a mode toggle leaf posts the catalog action to the modes API: SPC g e ends an active goal', async ({
    page,
    cockpit,
  }) => {
    const actions: unknown[] = [];
    await page.route('**/api/workspaces/*/sessions/*/plugins/modes/action', async (route) => {
      actions.push(route.request().postDataJSON());
      await route.fulfill({ json: { version: 1, revision: 2, modes: [] } });
    });
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);
    cockpit.session.emit({
      type: 'entry_appended',
      entry: {
        type: 'custom',
        customType: 'po-modes',
        data: {
          version: 1,
          // Above any revision the session's own selection answer may race in with.
          revision: 99,
          modes: [
            {
              id: 'goal',
              label: 'Goal',
              description: '',
              order: 20,
              activation: 'active',
              condition: 'ready',
              actions: [
                { id: 'start', label: 'start', description: '', enabled: false, needsInput: true },
                {
                  id: 'end',
                  transition: 'deactivate',
                  label: 'end',
                  description: '',
                  enabled: true,
                  needsInput: false,
                },
              ],
            },
          ],
        },
      },
    });

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await page.keyboard.press('g');
    await expect(page.getByTestId('palette')).toHaveAttribute('data-path', 'g');
    await page.keyboard.press('e');

    await expect.poll(() => actions).toEqual([{ mode: 'goal', action: 'end' }]);
    await expect(page.getByTestId('palette')).toBeHidden();
  });

  test('an unbound key is ignored rather than typed into the search', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await page.keyboard.press('z');
    await expect(page.getByTestId('palette')).toHaveAttribute('data-path', '');
    await expect(page.getByTestId('palette-filter')).toHaveValue('');
  });

  test('SPC a r opens the temporary subagents tab', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForCommand('get_commands');
    cockpit.session.emit(COMMANDS);

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('palette')).toBeVisible();
    await expect(page.locator('[data-testid^="palette-item-"][data-key="a"]')).toHaveCount(1);
    await page.keyboard.press('a');
    await page.keyboard.press('r');
    await expect(page).toHaveURL(/\/subagents-fleet$/);
  });

  test('closing the palette hands the keyboard back to the composer', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();

    await page.getByTestId('composer-input').click();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('palette')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('palette')).toBeHidden();

    // Opened by a shortcut, so nothing on the page can restore focus for it:
    // the caret has to be handed back, or the next keystroke goes nowhere.
    await expect(page.getByTestId('composer-input')).toBeFocused();
    await page.keyboard.type('still typing');
    await expect(page.getByTestId('composer-input')).toHaveValue('still typing');
  });
});
