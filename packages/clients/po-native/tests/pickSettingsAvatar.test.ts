import { readFileSync } from 'node:fs';

import { PROFILE_ICON_MAX_DATA_URL_LENGTH } from '@agimon-ai/po-core/profileIdentity';
import { beforeEach, expect, it, vi } from 'vitest';

import { pickSettingsAvatar } from '../src/app/pickSettingsAvatar';

const picker = vi.hoisted(() => vi.fn());
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: picker }));
beforeEach(() => {
  picker.mockReset();
});

it('opens a single device image picker and returns data, never a URI', async () => {
  picker.mockResolvedValue({ canceled: false, assets: [{ base64: '/9j/AA==', uri: 'file:///private/photo.jpg' }] });
  await expect(pickSettingsAvatar()).resolves.toBe('data:image/jpeg;base64,/9j/AA==');
  expect(picker).toHaveBeenCalledWith(
    expect.objectContaining({ mediaTypes: ['images'], base64: true, allowsMultipleSelection: false }),
  );
});
it('preserves PNG type by signature rather than trusting its declared MIME type', async () => {
  picker.mockResolvedValue({ canceled: false, assets: [{ base64: 'iVBORw0KGgo=', mimeType: 'image/jpeg' }] });
  await expect(pickSettingsAvatar()).resolves.toBe('data:image/png;base64,iVBORw0KGgo=');
});
it('returns cancellation without reading an asset', async () => {
  picker.mockResolvedValue({ canceled: true, assets: null });
  await expect(pickSettingsAvatar()).resolves.toBeNull();
});
it.each([
  ['empty', { assets: [] }],
  ['URI only', { assets: [{ uri: 'https://example.com/remote.jpg' }] }],
  ['oversized', { assets: [{ base64: 'a'.repeat(PROFILE_ICON_MAX_DATA_URL_LENGTH) }] }],
  ['invalid base64', { assets: [{ base64: '<svg />' }] }],
  ['SVG', { assets: [{ base64: btoa('<svg></svg>') }] }],
] as const)('refuses %s data', async (_label, result) => {
  picker.mockResolvedValue({ canceled: false, ...result });
  await expect(pickSettingsAvatar()).rejects.toThrow();
});
it('propagates permission and device failures to the panel', async () => {
  picker.mockRejectedValue(new Error('Photo access denied'));
  await expect(pickSettingsAvatar()).rejects.toThrow('Photo access denied');
});
it('wires the optional capability into the native settings route without plugin imports of the device picker', () => {
  const route = readFileSync(new URL('../src/app/routes/SettingsSectionRoutes.tsx', import.meta.url), 'utf8');
  expect(route).toContain('pickAvatar={pickSettingsAvatar}');
  const panel = readFileSync(
    new URL(
      '../../../foundations/po-profile/src/extensions/(frontend)/_components/MyProfileSettings.native.tsx',
      import.meta.url,
    ),
    'utf8',
  );
  expect(panel).toContain('useMyProfile(api, t, pickAvatar)');
  expect(panel).not.toContain('expo-image-picker');
});
