import type { Page } from '@playwright/test';

import { type CockpitFixture, expect, test } from '../support/cockpit';

const state = (model: { id: string; provider: string }, thinkingLevel: string) => ({
  type: 'response',
  command: 'get_state',
  success: true,
  data: { model, thinkingLevel, isStreaming: false, sessionId: 'abc', sessionName: 'work', messageCount: 1 },
});

const MODELS = {
  type: 'response',
  command: 'get_available_models',
  success: true,
  data: {
    models: [
      { provider: 'openai', id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol', reasoning: true },
      { provider: 'anthropic', id: 'claude-opus-5', name: 'Claude Opus 5', reasoning: true },
      { provider: 'anthropic', id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', reasoning: false },
      // The picker only shows its filter above nine choices.
      ...Array.from({ length: 7 }, (_, index) => ({
        provider: 'openai',
        id: `extra-${index}`,
        name: `Extra ${index}`,
        reasoning: false,
      })),
    ],
  },
};

const LEVELS = {
  type: 'response',
  command: 'get_available_thinking_levels',
  success: true,
  data: { levels: ['off', 'low', 'medium', 'high', 'max'] },
};

async function openSettings(
  page: Page,
  cockpit: CockpitFixture,
  initial = state({ id: 'gpt-5.6-sol', provider: 'openai' }, 'max'),
) {
  cockpit.session.emit(initial);
  await page.goto(cockpit.sessionUrl);
  await page.getByTestId('session-settings-open').click();
  const row = page.getByTestId('settings-model-toggle');
  await expect(row).toContainText(initial.data.model.id);
  await expect(row).toContainText(initial.data.thinkingLevel);
  return row;
}

async function expandModels(page: Page, cockpit: CockpitFixture) {
  const { session } = cockpit;
  const count = (command: string) => session.received.filter((frame) => frame.type === command).length;
  const models = count(MODELS.command);
  const levels = count(LEVELS.command);
  session.deferCommand(MODELS.command);
  session.deferCommand(LEVELS.command);
  await page.getByTestId('settings-model-toggle').click();
  await expect.poll(() => count(MODELS.command)).toBe(models + 1);
  session.emit(MODELS);
  await expect.poll(() => count(LEVELS.command)).toBe(levels + 1);
  session.emit(LEVELS);
  const popup = page.getByTestId('model-popup');
  await popup.getByRole('option', { name: /^Other models \(/ }).click();
  await expect(popup.getByTestId('model-anthropic-claude-opus-5')).toBeVisible();
  return popup;
}

test('filters models in composer settings and follows the confirmed model and effort', async ({ page, cockpit }) => {
  const row = await openSettings(page, cockpit);
  const popup = await expandModels(page, cockpit);
  await expect(popup.getByTestId('model-openai-gpt-5.6-sol')).toHaveAttribute('data-current', 'true');
  await expect(popup.getByTestId('thinking-max')).toHaveAttribute('data-current', 'true');

  await page.getByTestId('model-filter').fill('dismiss before reopening');
  await row.click();
  await expect(popup).toBeHidden();
  await expandModels(page, cockpit);
  await expect(page.getByTestId('model-filter')).toHaveValue('');
  await page.getByTestId('model-filter').fill('opus');
  await expect(popup.getByTestId('model-anthropic-claude-haiku-4-5')).toBeHidden();
  await popup.getByTestId('model-anthropic-claude-opus-5').click();

  const sent = await cockpit.session.waitForCommand('set_model');
  expect(sent).toMatchObject({ provider: 'anthropic', modelId: 'claude-opus-5' });
  await expect(popup).toBeVisible();
  cockpit.session.emit(state({ id: 'claude-opus-5', provider: 'anthropic' }, 'high'));
  await expect(row).toContainText('claude-opus-5');
  await expect(row).toContainText('high');
  await expect(popup.getByTestId('model-anthropic-claude-opus-5')).toHaveAttribute('data-current', 'true');
});

test('accepts rapid model picks while the first switch is outstanding', async ({ page, cockpit }) => {
  const row = await openSettings(page, cockpit);
  const popup = await expandModels(page, cockpit);
  const opus = popup.getByTestId('model-anthropic-claude-opus-5');
  const haiku = popup.getByTestId('model-anthropic-claude-haiku-4-5');
  cockpit.session.deferCommand('set_model');
  await opus.click();
  expect(await cockpit.session.waitForCommand('set_model')).toMatchObject({
    provider: 'anthropic',
    modelId: 'claude-opus-5',
  });
  await haiku.click();
  cockpit.session.emit({ type: 'response', command: 'set_model', success: true });
  await expect
    .poll(() => cockpit.session.received.filter((frame) => frame.type === 'set_model').map((frame) => frame.modelId))
    .toEqual(['claude-opus-5', 'claude-haiku-4-5']);
  cockpit.session.emit(state({ id: 'claude-haiku-4-5', provider: 'anthropic' }, 'off'));
  await expect(row).toContainText('claude-haiku-4-5');
  await expect(haiku).toHaveAttribute('data-current', 'true');
  await expect(opus).toHaveAttribute('data-current', 'false');
});

test('lists the host pins first in the model popup and marks them', async ({ page, cockpit }) => {
  await page.route('**/api/plugins/po/pinned-models', (route) =>
    route.fulfill({ json: { models: ['anthropic/claude-haiku-4-5', 'gone/not-connected'] } }),
  );
  await openSettings(page, cockpit);
  const popup = await expandModels(page, cockpit);
  const pinned = popup.getByTestId('model-anthropic-claude-haiku-4-5');
  await expect(pinned).toHaveAttribute('data-pinned', 'true');
  await expect(pinned.getByRole('img', { name: 'Pinned' })).toBeVisible();
  await expect(popup.locator('[data-testid^="model-"][data-current]').first()).toHaveAttribute(
    'data-testid',
    'model-anthropic-claude-haiku-4-5',
  );
  // A pin whose provider is not connected is never offered.
  await expect(popup.getByTestId('model-gone-not-connected')).toHaveCount(0);
});
test('picks a thinking level and shows a refused pick', async ({ page, cockpit }) => {
  const row = await openSettings(page, cockpit);
  const popup = await expandModels(page, cockpit);
  cockpit.session.deferCommand('set_thinking_level');
  await page.getByTestId('thinking-low').focus();
  await page.getByTestId('thinking-low').press('Enter');
  const sent = await cockpit.session.waitForCommand('set_thinking_level');
  expect(sent.level).toBe('low');
  await expect(popup).toBeVisible();
  await expect(page.getByTestId('thinking-low')).toBeFocused();

  cockpit.session.emit({ type: 'response', command: 'set_thinking_level', success: false, error: 'level unsupported' });
  await expect(page.getByText('level unsupported')).toBeVisible();
  await expect(row).toContainText('max');
});

// Plan mode applies its configured planning model and effort as it activates,
// and /effort changes the effort on its own. Nothing on this page asked for
// either, so the pushed frames are all the row has to follow. Pi has a wire
// event for the level but none for the model, which the runtime journals.
test('follows a model and a thinking level the session switched on its own behalf', async ({ page, cockpit }) => {
  const row = await openSettings(page, cockpit, state({ id: 'claude-opus-5', provider: 'anthropic' }, 'medium'));
  const stateRequests = () => cockpit.session.received.filter((frame) => frame.type === 'get_state').length;
  const asked = stateRequests();
  cockpit.session.emit({ type: 'thinking_level_changed', level: 'max' });

  await expect(row).toContainText('max');
  // The model the same get_state reported is left alone.
  await expect(row).toContainText('claude-opus-5');
  expect(stateRequests()).toBe(asked);

  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      id: 'e-model-1',
      type: 'custom',
      customType: 'po-agent-model',
      data: { provider: 'openai', id: 'gpt-5.6-sol' },
    },
  });

  await expect(row).toContainText('gpt-5.6-sol');
  // The level the pushed frame set survives the model landing after it.
  await expect(row).toContainText('max');
  expect(stateRequests()).toBe(asked);
});
