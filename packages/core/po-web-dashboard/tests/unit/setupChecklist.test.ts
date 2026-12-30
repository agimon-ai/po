import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-core/web', () => vi.importActual('../../../po-core/src/web/services/i18n/index.ts'));
vi.mock('@agimon-ai/po-web-security/browser', () => ({ fetchWithStepUp: vi.fn() }));
vi.mock('../../src/web/stores/firstRunStore', () => ({}));
vi.mock('../../src/web/stores/sessionsStore', () => ({}));

import { SetupChecklistView } from '../../src/web/components/SetupChecklist';
import {
  earliestTime,
  modelTiersReady,
  isConnectedModel,
  SETUP_CHECKLIST_GRACE_MS,
  setupChecklistVisible,
  type SetupStatus,
  setupSteps,
} from '../../src/web/lib/setupChecklist';

const noop = (): void => undefined;

describe('isConnectedModel', () => {
  it('counts a stored sign-in or a key, never a bridge placeholder or a Po feature', () => {
    const provider = { id: 'p', name: 'P', methods: [] };
    expect(isConnectedModel({ ...provider, authenticated: { type: 'oauth', source: 'stored' } })).toBe(true);
    expect(isConnectedModel({ ...provider, authenticated: { type: 'api_key', source: 'ANTHROPIC_API_KEY' } })).toBe(
      true,
    );
    expect(isConnectedModel({ ...provider, authenticated: { type: 'api_key', source: 'fallback' } })).toBe(false);
    expect(isConnectedModel(provider)).toBe(false);
    expect(
      isConnectedModel({ ...provider, kind: 'po-feature', authenticated: { type: 'oauth', source: 'stored' } }),
    ).toBe(false);
  });
});

describe('setupChecklistVisible', () => {
  const NOW = Date.parse('2026-12-10T00:00:00Z');
  const DAY = SETUP_CHECKLIST_GRACE_MS / 3;
  const missing = [{ done: false, required: true }, { done: false }];
  const connected = [{ done: true, required: true }, { done: false }];
  it.each([
    ['a missing required step, long after first use', missing, NOW - 30 * DAY, true],
    ['a missing required step before first use is known', missing, undefined, true],
    ['optional steps left on day 2', connected, NOW - 2 * DAY, true],
    ['optional steps left on day 3', connected, NOW - 3 * DAY, false],
    ['optional steps left before first use is known', connected, undefined, false],
    ['every step done', [{ done: true, required: true }, { done: true }], NOW, false],
  ] as const)('%s', (_label, steps, firstUseAt, shown) => {
    expect(setupChecklistVisible(steps, firstUseAt, NOW)).toBe(shown);
  });

  it('reads the web steps from what the checklist knows', () => {
    expect(setupSteps({ model: 'missing', person: undefined })).toEqual([{ done: false, required: true }]);
    expect(setupSteps({ model: { provider: 'Claude' }, person: { name: 'Alex', synced: false } })).toEqual([
      { done: true, required: true },
      { done: true },
    ]);
  });

  it('starts the clock at the oldest readable time', () => {
    expect(earliestTime(['2026-12-05T00:00:00Z', 'not a date', '2026-12-01T00:00:00Z'])).toBe(
      Date.parse('2026-12-01T00:00:00Z'),
    );
    expect(earliestTime([])).toBeUndefined();
  });
});

it('prompts only for known incomplete tiers and counts the step until all three have a model', () => {
  const configured = { models: ['provider/model'] };
  const tiers = { fast: configured, standard: configured, strong: configured };
  const status = { model: { provider: 'Claude' }, person: undefined };
  expect(render(status)).not.toContain('setup-tiers');
  for (const tier of Object.keys(tiers)) {
    const tiersReady = modelTiersReady({ ...tiers, [tier]: { models: [] } });
    expect(render({ ...status, tiersReady })).toContain('setup-tiers');
  }
  const complete = { ...status, tiersReady: modelTiersReady(tiers) };
  expect(render(complete)).not.toContain('setup-tiers');
  expect(setupSteps(complete).map((step) => step.done)).toEqual([true, true]);
});

function render(status: SetupStatus): string {
  return renderToStaticMarkup(
    createElement(SetupChecklistView, {
      status,
      onConnect: noop,
      onSaveName: async () => true,
      onHide: noop,
    }),
  );
}

describe('SetupChecklistView', () => {
  it('counts what is done and names the connected model', () => {
    const html = render({ model: { provider: 'Claude' }, person: { name: '', synced: false } });
    expect(html).toContain('Finish setting up · 1 of 2 done');
    expect(html).toContain('Po thinks with Claude.');
    expect(html).toContain('data-testid="setup-add-name"');
  });

  it('asks gently for a skipped model, and is never a red failure', () => {
    const html = render({ model: 'missing', person: { name: 'Alex', synced: false } });
    expect(html).toContain('Finish setting up · 1 of 2 done');
    expect(html).toContain('data-testid="setup-connect"');
    expect(html).toContain('text-po-magenta');
    expect(html).not.toContain('text-po-red');
    expect(html).toContain('Po calls you Alex.');
  });

  it('leaves the name out where the host keeps no profile', () => {
    const html = render({ model: { provider: 'Claude' }, person: undefined });
    expect(html).toContain('1 of 1 done');
    expect(html).not.toContain('What Po calls you');
  });
});
