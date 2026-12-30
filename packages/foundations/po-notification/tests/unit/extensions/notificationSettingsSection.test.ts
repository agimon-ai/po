import { describe, expect, it } from 'vitest';

import { createNotificationSettingsSection } from '../../../src/extensions/(frontend)/_lib/notificationSettings';

describe('notification settings section', () => {
  it('draws the idle check model as a Model choice on the Fast tier with its thinking key', () => {
    const section = createNotificationSettingsSection((_key, fallback) => fallback);
    const field = section.fields.find(({ id }) => id === 'idle-check-model');
    expect(field).toMatchObject({
      kind: 'model',
      keyPath: ['notifications', 'idleCheckModel'],
      thinkingKeyPath: ['notifications', 'idleCheckThinking'],
      defaultTier: 'fast',
    });
    expect(field).not.toHaveProperty('optionsFrom');
    expect(field?.placeholder).toBeUndefined();
  });
});
