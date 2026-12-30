import type { Page } from '@playwright/test';

import { type CockpitFixture, expect, test } from '../support/cockpit';

test.use({ template: 'po-template-elegant', assets: 'synced' });
async function openSettings(page: Page, cockpit: CockpitFixture) {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('session-settings-open').click();
  await expect(page.getByTestId('session-settings-sheet')).toBeVisible();
  await expect(page.getByTestId('settings-preset-toggle')).toBeEnabled();
}

// Inline pickers offer a filter only beyond the digit shortcuts.
const extraChoices = Array.from({ length: 10 }, (_, i) => 'other-' + i);
// Exactly what a live headless Po session emitted, escapes and all.
const LIVE =
  '\u001b[38;2;81;175;239m[copilot]\u001b[39m\u001b[38;2;91;98;104m:\u001b[39m\u001b[38;2;156;160;164mdevelopment,testing\u001b[39m';
const PENDING = '\u001b[38;2;236;190;123m[minimal]\u001b[39m\u001b[38;2;156;160;164mdevelopment\u001b[39m';
const WITH_PROFILE =
  '\u001b[38;2;152;190;101m*reviewer*\u001b[39m:\u001b[38;2;81;175;239m[copilot]\u001b[39m:\u001b[38;2;156;160;164mplatform\u001b[39m';

const status = (statusKey: string, statusText?: string) => ({
  type: 'extension_ui_request',
  id: `st-${statusKey}-${Math.random()}`,
  method: 'setStatus',
  statusKey,
  ...(statusText === undefined ? {} : { statusText }),
});

test('renders the selection the session publishes on the sheet', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-preset', LIVE));
  cockpit.session.emit(status('po-domain', 'development,testing'));

  await expect(page.getByTestId('settings-preset-toggle')).toContainText('copilot');
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('development');
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('+1');
});

test('shows the profile the session publishes on its own axis', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-preset', WITH_PROFILE));
  cockpit.session.emit(status('po-profile', 'reviewer'));

  await expect(page.getByTestId('settings-profile-toggle')).toContainText('reviewer');
  await expect(page.getByTestId('settings-preset-toggle')).toContainText('copilot');
});

test('keeps the preset picker interactive while the agent is working', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-preset', LIVE));
  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'still working' },
  });
  await expect(page.getByTestId('entry-assistant')).toHaveAttribute('data-streaming', 'true');

  await page.getByTestId('settings-preset-toggle').click();
  const sent = await cockpit.session.waitForCommand('prompt');
  expect(sent.message).toBe('/preset');
  expect(cockpit.session.received.some((frame) => frame.type === 'abort' || frame.type === 'steer')).toBe(false);
  await expect(page.getByTestId('entry-assistant')).toHaveAttribute('data-streaming', 'true');

  await page.getByTestId('settings-model-toggle').click();
  await expect(page.getByTestId('model-popup')).toBeVisible();
  await expect(page.getByTestId('settings-preset-toggle')).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('session-settings-sheet')).toBeHidden();
  cockpit.session.emit({ type: 'agent_settled' });
  await expect(page.getByTestId('entry-assistant')).toHaveAttribute('data-streaming', 'false');
});

test.describe('direct profile switching', () => {
  test.use({ directSettingsSwitch: true });

  const profileRoute = (cockpit: CockpitFixture, leaf: 'profiles' | 'pick') =>
    `${cockpit.url}/api/workspaces/*/sessions/${encodeURIComponent(cockpit.session.id)}/plugins/profile/${leaf}`;

  test('offers the empty profile axis once the session reports profiles exist', async ({ page, cockpit }) => {
    let catalogRequests = 0;
    const pickRequests: unknown[] = [];
    await page.route(profileRoute(cockpit, 'profiles'), async (route) => {
      catalogRequests += 1;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ readiness: 'ready', profiles: [{ name: 'reviewer', sourceId: 'user' }] }),
      });
    });
    await page.route(profileRoute(cockpit, 'pick'), async (route) => {
      pickRequests.push(route.request().postDataJSON());
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ status: 'accepted', id: 'profile-pick-none' }),
      });
    });
    await openSettings(page, cockpit);

    cockpit.session.emit(status('po-profile', ''));

    await expect(page.getByTestId('settings-profile-toggle')).toContainText('None');

    await page.getByTestId('settings-profile-toggle').click();
    const list = page.getByTestId('session-settings-sheet').getByRole('listbox');
    await expect(list).toBeVisible();
    await expect.poll(() => catalogRequests).toBeGreaterThan(0);
    const none = list.getByRole('option', { name: 'None' });
    await expect(none).toHaveAttribute('aria-selected', 'true');
    await none.click();
    await expect(list).toBeHidden();
    expect(pickRequests).toEqual([]);
  });

  test('filters profiles and closes after a single selection', async ({ page, cockpit }) => {
    const pickRequests: Array<Record<string, unknown>> = [];
    await page.route(profileRoute(cockpit, 'profiles'), async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          readiness: 'ready',
          profiles: ['reviewer', 'ponytail', ...extraChoices].map((name) => ({ name, sourceId: 'user' })),
        }),
      });
    });
    await page.route(profileRoute(cockpit, 'pick'), async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      pickRequests.push(body);
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ status: 'accepted', id: 'profile-pick-1' }),
      });
    });
    await openSettings(page, cockpit);
    cockpit.session.emit(status('po-profile', 'reviewer'));
    await page.getByTestId('settings-profile-toggle').click();

    const sheet = page.getByTestId('session-settings-sheet');
    const list = sheet.getByRole('listbox');
    await expect(list).toBeVisible();
    await sheet.locator('[data-slot="picker-filter"]').fill('ponytail');
    await list.getByRole('option', { name: 'ponytail' }).click();
    await expect.poll(() => pickRequests).toEqual([{ profile: 'ponytail', requestId: expect.any(String) }]);
    await expect(list).toBeHidden();
    await expect(page.getByTestId('settings-profile-toggle')).toContainText('ponytail');
  });
});

test('reflects a newly published pending preset', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-preset', LIVE));

  await expect(page.getByTestId('settings-preset-toggle')).toContainText('copilot');
  cockpit.session.emit(status('po-preset', PENDING));
  await expect(page.getByTestId('settings-preset-toggle')).toContainText('minimal');
});

test('falls back to placeholders when the session publishes no selection', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  await expect(page.getByTestId('settings-preset-toggle')).toContainText('Not set');
  // An axis the session has not published stays off the sheet instead of
  // dangling an empty menu; an empty publish is what shows the placeholder.
  await expect(page.getByTestId('settings-profile-toggle')).toHaveCount(0);
  await expect(page.getByTestId('settings-domains-toggle')).toHaveCount(0);

  cockpit.session.emit(status('po-domain', ''));
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('no domains');
});

test('invokes the command that changes the domains', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-domain', 'development,testing'));
  await page.getByTestId('settings-domains-toggle').click();

  const sent = await cockpit.session.waitForCommand('prompt');
  expect(sent.message).toBe('/domains');
});

const DOMAIN_OPTIONS = ['[ ] design', '[x] development', '[x] testing', ...extraChoices.map((name) => '[ ] ' + name)];

test('drafts filtered domain choices and applies one complete selection', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);
  cockpit.session.emit(status('po-domain', 'development,testing'));
  await page.getByTestId('settings-domains-toggle').click();
  await cockpit.session.waitForCommand('prompt');
  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'domains-apply',
    method: 'select',
    title: 'Domains (active: development, testing)',
    options: DOMAIN_OPTIONS,
  });

  const dialog = page.getByTestId('dialog');
  const filter = dialog.locator('[data-slot="picker-filter"]');
  const apply = dialog.locator('[data-slot="picker-apply"]');
  await expect(apply).toBeDisabled();
  await expect(dialog.getByTestId('dialog-option-1')).toHaveAttribute('aria-selected', 'true');
  await filter.press('ArrowDown');
  const cursorOption = dialog.getByTestId('dialog-option-2');
  await expect(cursorOption).toHaveAttribute('data-cursor', 'true');
  await expect(filter).toHaveAttribute('aria-activedescendant', (await cursorOption.getAttribute('id')) ?? '');
  await filter.fill('design');
  // Rapid repicks must reverse the draft, not accumulate duplicate entries.
  await filter.press('Enter');
  await expect(apply).toBeEnabled();
  await filter.press('Enter');
  await expect(apply).toBeDisabled();
  await filter.press('Enter');
  await expect(dialog.getByTestId('dialog-option-0')).toHaveAttribute('aria-selected', 'true');
  await expect(dialog).toBeVisible();
  await expect(apply).toBeEnabled();
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('development');
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('+1');
  expect(cockpit.session.received.filter((frame) => frame.type === 'extension_ui_response')).toHaveLength(0);

  // Enter on a footer button must activate that button, not toggle the list again.
  await apply.focus();
  await apply.press('Enter');
  const answer = await cockpit.session.waitForCommand('extension_ui_response');
  expect(answer.id).toBe('domains-apply');
  expect(JSON.parse(String(answer.value))).toEqual({
    kind: 'po-domains-selection',
    version: 1,
    domains: expect.arrayContaining(['design', 'development', 'testing']),
  });
  expect(JSON.parse(String(answer.value)).domains).toHaveLength(3);
  expect(cockpit.session.received.filter((frame) => frame.type === 'extension_ui_response')).toHaveLength(1);
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('development');
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('+1');
  cockpit.session.emit(status('po-domain', 'development,testing,design'));
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('development');
  await expect(page.getByTestId('settings-domains-toggle')).toContainText('+2');
});

test('applies an empty domains selection instead of cancelling', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);
  cockpit.session.emit(status('po-domain', 'development,testing'));
  await page.getByTestId('settings-domains-toggle').click();
  await cockpit.session.waitForCommand('prompt');
  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'domains-empty',
    method: 'select',
    title: 'Domains (active: development, testing)',
    options: DOMAIN_OPTIONS,
  });

  const dialog = page.getByTestId('dialog');
  await dialog.getByTestId('dialog-option-1').click();
  await dialog.getByTestId('dialog-option-2').click();
  await expect(dialog).toBeVisible();
  expect(cockpit.session.received.filter((frame) => frame.type === 'extension_ui_response')).toHaveLength(0);
  await dialog.locator('[data-slot="picker-apply"]').click();
  const answer = await cockpit.session.waitForCommand('extension_ui_response');
  expect(JSON.parse(String(answer.value))).toEqual({ kind: 'po-domains-selection', version: 1, domains: [] });
  expect(answer.cancelled).not.toBe(true);
  await expect(dialog).toBeHidden();
});

for (const dismissal of ['Cancel', 'Escape', 'outside'] as const) {
  test(`${dismissal} discards a domain draft and reopening restores committed choices`, async ({ page, cockpit }) => {
    await openSettings(page, cockpit);
    cockpit.session.emit(status('po-domain', 'development,testing'));
    await page.getByTestId('settings-domains-toggle').click();
    await cockpit.session.waitForCommand('prompt');
    const request = {
      type: 'extension_ui_request',
      id: `domains-discard-${dismissal}`,
      method: 'select',
      title: 'Domains (active: development, testing)',
      options: DOMAIN_OPTIONS,
    };
    cockpit.session.emit(request);

    const dialog = page.getByTestId('dialog');
    await dialog.getByTestId('dialog-option-0').click();
    await expect(dialog.getByTestId('dialog-option-0')).toHaveAttribute('aria-selected', 'true');
    if (dismissal === 'Cancel') {
      const cancel = dialog.locator('[data-slot="picker-cancel"]');
      await cancel.focus();
      await cancel.press('Enter');
    } else if (dismissal === 'Escape') {
      await page.keyboard.press('Escape');
    } else {
      await page.mouse.click(5, 5);
    }
    const answer = await cockpit.session.waitForCommand('extension_ui_response');
    expect(answer.cancelled).toBe(true);
    expect(answer.value).toBeUndefined();
    await expect(dialog).toBeHidden();
    if (dismissal !== 'Cancel') {
      await expect(page.getByTestId('session-settings-sheet')).toBeHidden();
      await page.getByTestId('session-settings-open').click();
    }
    await expect(page.getByTestId('settings-domains-toggle')).toContainText('development');
    await expect(page.getByTestId('settings-domains-toggle')).toContainText('+1');

    await page.getByTestId('settings-domains-toggle').click();
    cockpit.session.emit({ ...request, id: `${request.id}-reopened` });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('dialog-option-0')).toHaveAttribute('aria-selected', 'false');
    await expect(dialog.getByTestId('dialog-option-1')).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.locator('[data-slot="picker-apply"]')).toBeDisabled();
    await page.keyboard.press('Escape');
  });
}

test('says the axis is asking until the agent answers', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-preset', LIVE));
  await expect(page.getByTestId('settings-preset-toggle')).toContainText('copilot');
  const button = page.getByTestId('settings-preset-toggle');
  await expect(button).toHaveAttribute('aria-expanded', 'false');

  await button.click();
  await cockpit.session.waitForCommand('prompt');

  await expect(button).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText(/Asking the session/)).toBeVisible();

  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'mode-menu-pending',
    method: 'select',
    title: 'pick a preset',
    options: ['minimal', 'copilot'],
  });

  await expect(page.getByTestId('dialog')).toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText(/Asking the session/)).toBeHidden();
});

test('stops asking when the run settles without a menu', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-preset', LIVE));
  await expect(page.getByTestId('settings-preset-toggle')).toContainText('copilot');
  await page.getByTestId('settings-preset-toggle').click();
  await cockpit.session.waitForCommand('prompt');
  await expect(page.getByTestId('settings-preset-toggle')).toHaveAttribute('aria-expanded', 'true');

  // A command that answers with no dialog must not leave the button asking.
  cockpit.session.emit({ type: 'agent_settled' });
  await expect(page.getByTestId('settings-preset-toggle')).toHaveAttribute('aria-expanded', 'false');
});

test('filters the inline preset menu and selects by keyboard', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-preset', LIVE));
  await page.getByTestId('settings-preset-toggle').click();
  await cockpit.session.waitForCommand('prompt');

  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'mode-menu',
    method: 'select',
    title: 'pick a preset',
    options: ['minimal', 'copilot', 'writing', ...extraChoices],
  });

  const dialog = page.getByTestId('dialog');
  await expect(dialog).toHaveAttribute('data-dialog-menu', 'preset');

  const filter = dialog.locator('[data-slot="picker-filter"]');
  await filter.fill('writing');
  await expect(page.getByTestId('dialog-option-0')).toBeHidden();
  await expect(filter).toHaveAttribute('aria-activedescendant', /.+/);
  await filter.press('Enter');
  const answer = await cockpit.session.waitForCommand('extension_ui_response');
  expect(answer.value).toBe('writing');
  await expect(dialog).toBeHidden();
});

test('lists mode states and active goal detail in settings', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('plan-mode'));
  cockpit.session.emit(status('goal', 'ship the parity gate'));

  await expect(page.getByTestId('mode-plan')).toHaveAttribute('data-availability', 'off');
  await expect(page.getByTestId('mode-goal')).toHaveAttribute('data-availability', 'on');
  await expect(page.getByTestId('mode-note-goal')).toContainText('ship the parity gate');
  await expect(page.getByTestId('mode-calendar')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('session-settings-sheet')).toBeHidden();
});

test('the journaled catalog drives the switches and rows send /mode for their mode', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      customType: 'po-modes',
      data: {
        version: 1,
        revision: 1,
        modes: [
          {
            id: 'help',
            label: 'Help',
            description: '',
            order: 10,
            activation: 'active',
            condition: 'ready',
            actions: [],
          },
          {
            id: 'loop',
            label: 'Loop',
            description: '',
            order: 30,
            activation: 'inactive',
            condition: 'ready',
            actions: [],
          },
        ],
      },
    },
  });

  // Help publishes no status, yet the catalog says it is on.
  await expect(page.getByTestId('mode-help')).toHaveAttribute('data-availability', 'on');
  await expect(page.getByTestId('mode-loop')).toHaveAttribute('data-availability', 'off');
  await expect(page.getByTestId('mode-plan')).toHaveAttribute('data-availability', 'unavailable');

  await page.getByTestId('mode-help').getByRole('switch').click();
  const prompt = await cockpit.session.waitForCommand('prompt');
  expect(prompt.message).toBe('/mode help');
});

test('calendar layer status does not expose a removed mode', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('po-calendar', 'every 5m'));
  cockpit.session.emit(status('plan-mode', 'active'));
  await expect(page.getByTestId('mode-plan')).toHaveAttribute('data-availability', 'on');
  await expect(page.getByTestId('mode-calendar')).toHaveCount(0);

  cockpit.session.emit(status('po-calendar'));
  cockpit.session.emit(status('plan-mode', ''));
  await expect(page.getByTestId('mode-plan')).toHaveAttribute('data-availability', 'off');
  await expect(page.getByTestId('mode-calendar')).toHaveCount(0);
});

test('a mode opt-in question opens inline under the switch', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('plan-mode'));
  await expect(page.getByTestId('mode-plan')).toHaveAttribute('data-availability', 'off');
  await page.getByTestId('mode-plan').getByRole('switch').click();

  const prompt = await cockpit.session.waitForCommand('prompt');
  expect(prompt.message).toBe('/mode plan');

  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'plan-flavor',
    method: 'select',
    title: 'Activate: Flavor',
    options: ['Normal', 'Debug', 'Fable'],
  });

  const dialog = page.getByTestId('mode-question').getByTestId('dialog');
  await expect(dialog).toHaveAttribute('data-dialog-menu', 'mode');

  await page.getByTestId('dialog-option-1').click();
  const answer = await cockpit.session.waitForCommand('extension_ui_response');
  expect(answer.value).toBe('Debug');
  await expect(dialog).toBeHidden();
});

test('escaping a mode opt-in question tells the agent and closes the sheet', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  cockpit.session.emit(status('plan-mode'));
  await expect(page.getByTestId('mode-plan')).toHaveAttribute('data-availability', 'off');
  await page.getByTestId('mode-plan').getByRole('switch').click();
  await cockpit.session.waitForCommand('prompt');

  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'plan-flavor-2',
    method: 'select',
    title: 'Activate: Flavor',
    options: ['Normal', 'Debug'],
  });
  await expect(page.getByTestId('dialog')).toBeVisible();

  await page.keyboard.press('Escape');

  // An unanswered request would strand the run, so escape cancels it out loud.
  const answer = await cockpit.session.waitForCommand('extension_ui_response');
  expect(answer.cancelled).toBe(true);
  await expect(page.getByTestId('dialog')).toBeHidden();
  await expect(page.getByTestId('session-settings-sheet')).toBeHidden();
});

test('a mode that cannot run here is offered as unavailable, with the reason', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);

  // The runtime journals its catalog, which says per action whether it can run
  // here. Autonomous voice captures from the terminal's own microphone, so it
  // refuses a cockpit and says so.
  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      id: 'cat-1',
      customType: 'po-modes',
      data: {
        version: 1,
        revision: 1,
        modes: [
          {
            id: 'voice-auto',
            label: 'Autonomous voice',
            description: 'autonomous capture',
            order: 30,
            activation: 'inactive',
            condition: 'ready',
            actions: [
              {
                id: 'activate',
                label: 'Activate',
                description: '',
                needsInput: false,
                enabled: false,
                disabledReason: 'Autonomous voice requires an interactive session.',
              },
            ],
          },
        ],
      },
    },
  });

  const row = page.getByTestId('mode-voice');
  await expect(page.getByTestId('mode-autonomous voice')).toHaveCount(0);
  await expect(row).toHaveAttribute('data-availability', 'unavailable');
  await expect(page.getByTestId('mode-note-voice')).toContainText('Autonomous voice requires an interactive session.');

  // The row cannot be clicked into a dead end that answers only after a round trip.
  await expect(row.getByRole('switch')).toBeDisabled();
});

for (const width of [1280, 768, 360]) {
  test(`truncates long summaries and keeps the inline model picker usable at ${width}px`, async ({ page, cockpit }) => {
    await page.setViewportSize({ width, height: 800 });
    const mode = 'a-very-long-composition-provided-preset-name'.repeat(4);
    const profile = 'a-very-long-session-profile-name-for-review';
    const domains = 'development-with-very-long-name,testing-with-very-long-name';
    const model = 'a-very-long-provider-model-name-with-version-and-release';
    cockpit.session.emit({
      type: 'response',
      command: 'get_state',
      success: true,
      data: { model: { id: model, provider: 'openai' }, thinkingLevel: 'max', isStreaming: false },
    });
    await openSettings(page, cockpit);
    cockpit.session.emit(status('po-preset', `[${mode}]`));
    cockpit.session.emit(status('po-profile', profile));
    cockpit.session.emit(status('po-domain', domains));

    await expect(page.getByTestId('settings-preset-toggle')).toContainText(mode);
    await expect(page.getByTestId('settings-model-toggle')).toContainText(model);

    for (const axis of ['preset', 'profile', 'domains', 'model']) {
      const button = page.getByTestId(`settings-${axis}-toggle`);
      await expect(button).toHaveAccessibleName(
        new RegExp(
          axis === 'model'
            ? model
            : axis === 'preset'
              ? mode
              : axis === 'profile'
                ? profile
                : 'development-with-very-long-name',
        ),
      );
      const bounds = await button.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
    }
    const label = page.getByTestId('settings-preset-toggle').getByText(mode, { exact: true });
    expect(await label.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    expect(await label.evaluate((node) => getComputedStyle(node).textOverflow)).toBe('ellipsis');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const modelButton = page.getByTestId('settings-model-toggle');
    await modelButton.focus();
    await modelButton.press('Enter');
    const popup = page.getByTestId('model-popup');
    await expect(popup).toBeVisible();
    const popupBounds = await popup.boundingBox();
    expect(popupBounds!.x).toBeGreaterThanOrEqual(0);
    expect(popupBounds!.x + popupBounds!.width).toBeLessThanOrEqual(width + 1);
    await page.keyboard.press('Escape');
    await expect(popup).toBeHidden();
    await expect(page.getByTestId('session-settings-sheet')).toBeHidden();
  });
}

test('accepts rapid preset repicks before the session publishes its next status', async ({ page, cockpit }) => {
  await openSettings(page, cockpit);
  const { session } = cockpit;
  session.emit(status('po-preset', LIVE));
  const preset = page.getByTestId('settings-preset-toggle');
  await expect(preset).toContainText('copilot');
  const options = ['minimal', 'copilot', 'writing'];
  for (const [index, pick] of options.entries()) {
    await preset.click();
    await expect
      .poll(() => session.received.filter((frame) => frame.type === 'prompt' && frame.message === '/preset').length)
      .toBe(index + 1);
    const id = 'repick-' + index;
    session.emit({ type: 'extension_ui_request', id, method: 'select', title: 'pick a preset', options });
    await page.getByTestId('settings-preset').getByRole('option', { name: pick }).click();
    await expect
      .poll(() => session.received.find((frame) => frame.type === 'extension_ui_response' && frame.id === id)?.value)
      .toBe(pick);
    await expect(preset).toHaveAttribute('aria-expanded', 'false');
    await expect(preset).toContainText('copilot');
  }
  session.emit(status('po-preset', '[writing]'));
  await expect(preset).toContainText('writing');
  await expect(page.getByTestId('session-settings-sheet')).toBeVisible();
});
