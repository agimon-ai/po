import { expect, it } from 'vitest';

import { settingsDirectoryFixture } from '../../src/web/lib/testing/settingsDirectory';

it.each(['web', 'mobile'] as const)('keeps browse order and finds the same intents on %s', (platform) => {
  const groups = settingsDirectoryFixture(platform);
  const hits = (q: string, context?: 'online' | 'offline' | 'all' | 'cloud') =>
    settingsDirectoryFixture(platform, q, context).flatMap(({ items }) => items);
  expect(groups.map(({ id }) => id)).toEqual(['account', 'host', 'workspace', 'device']);
  expect(groups[1]?.items.slice(0, 3).map(({ id }) => id)).toEqual(['providers', 'extensions', 'devices']);
  expect(hits('  Dark MODE ').map(({ id }) => id)).toEqual(['appearance']);
  expect(hits('api-key').map(({ id }) => id)).toEqual(['providers']);
  expect(hits('new session defaults').map(({ id }) => id)).toEqual(['extensions', 'defaults']);
  expect(hits('codex plugins').map(({ id }) => id)).toEqual(['extensions']);
  expect(hits('image').map(({ id }) => id)).toEqual(['images', 'image-gen']);
  // Appearance is one page; layout lives inside it.
  expect(hits('layout').map(({ id }) => id)).toEqual(['appearance']);
  expect(hits('nothingquitelikethis')).toEqual([]);
  expect(hits('api key', 'offline')[0]).toMatchObject({ disabled: true, reason: 'Studio Mac is offline.' });
  expect(hits('api key', 'all')).toEqual([]);
  expect(hits('dark mode', 'all')[0]?.disabled).not.toBe(true);
  expect(settingsDirectoryFixture(platform, '', 'all').map(({ id }) => id)).toEqual(['account', 'device']);
  expect(settingsDirectoryFixture(platform, '', 'cloud')[1]?.label).toBe('Po Cloud');
  expect(hits('api key', 'cloud')[0]).toMatchObject({ path: 'Po Cloud › Providers' });
  expect(hits('remote control', 'cloud')).toEqual([]);
  expect(hits('portable preferences')[0]?.reason).toBe(
    platform === 'web' ? 'Read-only here. Edit in your signed-in Po account.' : undefined,
  );
  expect(hits('agent models')[0]).toMatchObject({ path: 'Studio Mac › Plugins › Team › Settings' });
  expect(hits('agent models')[0]?.disabled === true).toBe(platform === 'mobile');
});
