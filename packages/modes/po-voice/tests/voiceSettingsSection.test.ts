import { describe, expect, it } from 'vitest';

import { createVoiceSettingsSection } from '../src/extensions/(frontend)/_lib/voiceSettings';

describe('voice settings section', () => {
  const section = createVoiceSettingsSection((_key, fallback) => fallback);
  const byId = new Map(section.fields.map((field) => [field.id, field]));

  it('draws the correction model as a Model choice on the Fast tier with no thinking key', () => {
    const field = byId.get('correction-model');
    expect(field).toMatchObject({ kind: 'model', keyPath: ['voice', 'autoCapture', 'model'], defaultTier: 'fast' });
    expect(field?.thinkingKeyPath).toBeUndefined();
    expect(field).not.toHaveProperty('optionsFrom');
  });

  it('offers three Fast computer use models in the order they are tried', () => {
    expect(section.fields.filter(({ id }) => id.startsWith('fast-model')).map((field) => field.keyPath)).toEqual([
      ['voice', 'live', 'fastModel'],
      ['voice', 'live', 'fastModel2'],
      ['voice', 'live', 'fastModel3'],
    ]);
  });

  it('leaves the realtime and local speech models as they are', () => {
    expect(byId.get('live-model')?.kind).not.toBe('model');
    for (const field of section.fields.filter(
      ({ id }) => id.endsWith('-model') && !['correction-model', 'fast-model'].includes(id),
    ))
      expect(field.kind).not.toBe('model');
  });
});
