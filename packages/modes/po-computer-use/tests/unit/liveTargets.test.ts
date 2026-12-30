import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { expect, it } from 'vitest';

import { liveShareable, liveStartFailure } from '../../src/services/liveTargets';

it('offers only what the Mac helper will share', () => {
  const window = { windowId: '1', windowTitle: 'Title', applicationName: 'App' };
  expect(liveShareable({ ...window, bundleId: 'com.apple.Safari' })).toBe(true);
  expect(liveShareable({ ...window, bundleId: 'ai.agimon.po' })).toBe(true);
  expect(liveShareable({ scope: 'display', displayId: 2 })).toBe(true);
  for (const bundleId of ['com.apple.Passwords', 'com.apple.securityagent', '', undefined])
    expect(liveShareable({ ...window, bundleId })).toBe(false);
});

it.skipIf(!existsSync(new URL('../../../../../internal/', import.meta.url)))(
  'shows every refusal the Mac adapter can send, and nothing else',
  async () => {
    const adapter = await readFile(
      new URL('../../../../../internal/apps/desktop/src/adapters/macos/liveDesktopSession.ts', import.meta.url),
      'utf8',
    );
    const block = /const START_REFUSALS[^{]*\{([^}]*)\}/u.exec(adapter)?.[1] ?? '';
    const sentences = [...block.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
    expect(sentences).toHaveLength(5);
    for (const sentence of sentences) expect(liveStartFailure(sentence)).toBe(sentence);
    expect(liveStartFailure('Update Po Desktop: private window title')).toBe('Po Desktop could not start sharing.');
  },
);
