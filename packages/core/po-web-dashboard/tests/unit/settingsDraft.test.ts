import type { SettingsFieldContribution } from '@agimon-ai/po-core/web';
import { describe, expect, it } from 'vitest';

import {
  canSaveSettings,
  modelChoiceDrafts,
  settingsFieldDirty,
  settingsFieldKeys,
  plannedSettingsWrites,
  settingsKeyOf,
  settingsLockedReason,
} from '../../src/web/lib/settingsDraft';

/**
 * The rules a settings page runs on.
 *
 * These were inline in the component and therefore unchecked, which is how the
 * page shipped unable to show or save anything when no repository was open.
 */

const MODEL: SettingsFieldContribution = {
  id: 'main.model',
  label: 'main model',
  kind: 'select',
  keyPath: ['modes', 'planning', 'main', 'model'],
};
const THINKING: SettingsFieldContribution = {
  id: 'main.thinking',
  label: 'main thinking',
  kind: 'select',
  keyPath: ['modes', 'planning', 'main', 'thinking'],
};

describe('whether a save can be attempted', () => {
  it('allows a host save with no repository, because the host file stands alone', () => {
    // The regression this pins: the page required a repository for everything,
    // so with no session open it could neither show nor save a global setting.
    expect(canSaveSettings({ dirty: 1, scope: 'host', repoRoot: '' })).toBe(true);
  });

  it('needs a repository before it can write one', () => {
    expect(canSaveSettings({ dirty: 1, scope: 'repository', repoRoot: '' })).toBe(false);
    expect(canSaveSettings({ dirty: 1, scope: 'repository', repoRoot: '/repo' })).toBe(true);
  });

  it('has nothing to do when nothing changed', () => {
    expect(canSaveSettings({ dirty: 0, scope: 'host', repoRoot: '/repo' })).toBe(false);
  });
});

describe('which fields a save writes', () => {
  it('writes only the fields that were edited, in the order they are declared', () => {
    const planned = plannedSettingsWrites({
      fields: [MODEL, THINKING],
      drafts: { 'modes.planning.main.thinking': 'high' },
      scope: 'host',
      repoRoot: '',
      startingHash: 'h0',
    });

    expect(planned).toEqual([
      {
        repoRoot: '',
        scope: 'host',
        keyPath: ['modes', 'planning', 'main', 'thinking'],
        value: 'high',
        expectedHash: 'h0',
      },
    ]);
  });

  it('turns a cleared field into a removal rather than an empty value', () => {
    // The parser rejects a blank value, so clearing the key is the only way to
    // spell "inherit" in the file.
    const planned = plannedSettingsWrites({
      fields: [MODEL],
      drafts: { 'modes.planning.main.model': null },
      scope: 'repository',
      repoRoot: '/repo',
      startingHash: 'h0',
    });

    expect(planned[0]).toMatchObject({ value: null, scope: 'repository', repoRoot: '/repo' });
  });

  it('plans nothing when no field was touched', () => {
    expect(
      plannedSettingsWrites({ fields: [MODEL, THINKING], drafts: {}, scope: 'host', repoRoot: '', startingHash: '' }),
    ).toEqual([]);
  });
});

describe('which fields a scope may edit', () => {
  it('locks a key the chosen file is never read from', () => {
    expect(settingsLockedReason({ origin: 'default', scope: 'host' }, 'repository')).toBe('host only');
    expect(settingsLockedReason({ origin: 'default', scope: 'repository' }, 'host')).toBe('repository only');
  });

  it('leaves an overridable key editable at either scope', () => {
    expect(settingsLockedReason({ origin: 'default', scope: 'both' }, 'host')).toBeUndefined();
    expect(settingsLockedReason({ origin: 'default', scope: 'both' }, 'repository')).toBeUndefined();
  });

  it('says nothing about a key the page has not read yet', () => {
    expect(settingsLockedReason(undefined, 'host')).toBeUndefined();
  });
});

describe('the key a field writes', () => {
  it('is the dotted form the routes answer by', () => {
    expect(settingsKeyOf(MODEL)).toBe('modes.planning.main.model');
  });
});

it('preserves numeric settings as numbers without turning invalid drafts into clears', () => {
  const field: SettingsFieldContribution = {
    id: 'timeout',
    label: 'Timeout',
    kind: 'number',
    keyPath: ['voice', 'autoCapture', 'utteranceIdleMs'],
  };
  const planned = (value: string | null) =>
    plannedSettingsWrites({
      fields: [field],
      drafts: { 'voice.autoCapture.utteranceIdleMs': value },
      scope: 'host',
      repoRoot: '',
      startingHash: 'hash',
    })[0];
  expect(planned('3500')?.value).toBe(3500);
  expect(planned(null)?.value).toBeNull();
  expect(planned('invalid')?.value).toBe('invalid');
  expect(planned('Infinity')?.value).toBe('Infinity');
});

const CHOICE: SettingsFieldContribution = {
  id: 'autocompact.model',
  label: 'Summary model',
  kind: 'model',
  keyPath: ['modes', 'autocompact', 'model'],
  thinkingKeyPath: ['modes', 'autocompact', 'thinking'],
  defaultTier: 'fast',
};
const VOICE: SettingsFieldContribution = {
  id: 'voice.model',
  label: 'Correction model',
  kind: 'model',
  keyPath: ['voice', 'autoCapture', 'model'],
  defaultTier: 'fast',
};
const plan = (drafts: Record<string, string | null>) =>
  plannedSettingsWrites({ fields: [CHOICE], drafts, scope: 'host', repoRoot: '', startingHash: 'h1' }).map(
    ({ keyPath, value }) => [keyPath.join('.'), value],
  );

describe('a Model choice field', () => {
  it('reads and writes its thinking key beside the model key', () => {
    expect(settingsFieldKeys(CHOICE)).toEqual(['modes.autocompact.model', 'modes.autocompact.thinking']);
    expect(settingsFieldKeys(VOICE)).toEqual(['voice.autoCapture.model']);
  });

  it('saves a tier as the tier name and clears thinking, in one batch', () => {
    const drafts = modelChoiceDrafts(CHOICE, {}, { model: 'standard', thinking: null });
    expect(plan(drafts)).toEqual([
      ['modes.autocompact.model', 'standard'],
      ['modes.autocompact.thinking', null],
    ]);
  });

  it('saves Custom as provider/model-id plus thinking', () => {
    const drafts = modelChoiceDrafts(CHOICE, {}, { model: 'anthropic/claude-sonnet-5', thinking: 'low' });
    expect(plan(drafts)).toEqual([
      ['modes.autocompact.model', 'anthropic/claude-sonnet-5'],
      ['modes.autocompact.thinking', 'low'],
    ]);
  });

  it('resets by clearing both keys and reverts by dropping both drafts', () => {
    const reset = modelChoiceDrafts(CHOICE, {}, null);
    expect(plan(reset)).toEqual([
      ['modes.autocompact.model', null],
      ['modes.autocompact.thinking', null],
    ]);
    expect(modelChoiceDrafts(CHOICE, reset, undefined)).toEqual({});
  });

  it('counts as one dirty field whichever key changed', () => {
    expect(settingsFieldDirty(CHOICE, { 'modes.autocompact.thinking': 'low' })).toBe(true);
    expect(settingsFieldDirty(CHOICE, {})).toBe(false);
  });

  it('writes only the model key when the setting has no thinking', () => {
    const drafts = modelChoiceDrafts(VOICE, {}, { model: 'openai/gpt-5-mini', thinking: 'high' });
    expect(drafts).toEqual({ 'voice.autoCapture.model': 'openai/gpt-5-mini' });
  });
});
