import { expect, it, vi } from 'vitest';

import { hostChoicePreference } from '../src/services/hostChoicePreference';

it('stores only the versioned choice in SecureStore and drops removed or re-scoped hosts', async () => {
  let raw: string | null = null;
  const storage = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1 as const,
    getItemAsync: async () => raw,
    setItemAsync: async (_key: string, value: string) => {
      raw = value;
    },
    deleteItemAsync: vi.fn(async () => {
      raw = null;
    }),
  };
  const preference = hostChoicePreference(storage);
  for (const scope of ['other', undefined]) {
    await preference.select('a', 'mine');
    expect(JSON.parse(String(raw))).toEqual({ version: 1, hostId: 'a', scopeNamespace: 'mine' });
    expect(await preference.restore((id) => (id === 'a' ? 'mine' : undefined))).toBe('a');
    expect(await preference.restore(() => scope)).toBeUndefined();
    expect(raw).toBeNull();
  }
  await Promise.all([preference.select('a', 'mine'), preference.select()]);
  expect(raw).toBeNull();
});
