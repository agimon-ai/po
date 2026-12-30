import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNativeConfig } from '../config.cjs';

it('derives a separate app and widget identity from caller options', () => {
  const config = createNativeConfig({
    name: 'Sample',
    scheme: 'sample',
    bundleIdentifier: 'org.example.sample',
    androidPackage: 'org.example.android',
    appGroup: 'group.org.example.shared',
    identityIssuer: 'https://cloud.example/',
    apnsEnvironment: 'production',
  });
  expect(config).toMatchObject({
    name: 'Sample',
    scheme: 'sample',
    ios: { bundleIdentifier: 'org.example.sample', entitlements: { 'aps-environment': 'production' } },
    android: { package: 'org.example.android' },
    extra: { identityIssuer: 'https://cloud.example' },
  });
  expect(config.plugins).toContainEqual([
    'expo-widgets',
    expect.objectContaining({
      bundleIdentifier: 'org.example.sample.ExpoWidgetsTarget',
      groupIdentifier: 'group.org.example.shared',
    }),
  ]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('native account build configuration', () => {
  it('uses the app default only when the build has no nonblank issuer override', () => {
    const options = { defaultIdentityIssuer: 'https://default.example' };
    vi.stubEnv('PO_NATIVE_IDENTITY_ISSUER', '  ');
    expect(createNativeConfig(options).extra?.identityIssuer).toBe('https://default.example');
    vi.stubEnv('PO_NATIVE_IDENTITY_ISSUER', ' https://override.example ');
    expect(createNativeConfig(options).extra?.identityIssuer).toBe('https://override.example');
  });
  it('registers the Po callback and Apple native capability with an overridable HTTPS issuer', async () => {
    vi.stubEnv('PO_NATIVE_IDENTITY_ISSUER', 'https://fake-identity.example.com/');
    const { default: config } = await import('../app.config');
    expect(config.extra?.identityIssuer).toBe('https://fake-identity.example.com');
    expect(config.scheme).toBe('po');
    expect(config.ios?.usesAppleSignIn).toBe(true);
    expect(config.plugins).toContain('expo-apple-authentication');
  });
  it.each(['http://fake.example.com', 'https://fake.example.com/path', 'https://fake.example.com?return=elsewhere'])(
    'refuses invalid issuer %s',
    async (value) => {
      vi.stubEnv('PO_NATIVE_IDENTITY_ISSUER', value);
      await expect(import('../app.config')).rejects.toThrow('HTTPS origin');
    },
  );
  it('refuses a production build without an explicit identity issuer', async () => {
    vi.stubEnv('PO_NATIVE_APNS_ENVIRONMENT', 'production');
    vi.stubEnv('PO_NATIVE_IDENTITY_ISSUER', '');
    await expect(import('../app.config')).rejects.toThrow('PO_NATIVE_IDENTITY_ISSUER must be set');
  });
  it('accepts a production build that names its identity issuer', async () => {
    vi.stubEnv('PO_NATIVE_APNS_ENVIRONMENT', 'production');
    vi.stubEnv('PO_NATIVE_IDENTITY_ISSUER', 'https://identity.example.com');
    const { default: config } = await import('../app.config');
    expect(config.extra?.identityIssuer).toBe('https://identity.example.com');
    expect(config.ios?.entitlements?.['aps-environment']).toBe('production');
  });
  it('registers the widget Xcode mod last so it runs before signing', async () => {
    vi.stubEnv('PO_NATIVE_APNS_ENVIRONMENT', 'development');
    vi.stubEnv('PO_NATIVE_IOS_PROFILE', 'app-profile');
    vi.stubEnv('PO_NATIVE_IOS_WIDGET_PROFILE', 'widget-profile');
    vi.stubEnv('PO_NATIVE_IOS_CODE_SIGN_IDENTITY', 'identity');
    const { default: config } = await import('../app.config');
    expect(config.plugins?.slice(-2)).toEqual([
      [
        '@agimon-ai/po-expo-signing',
        {
          PO_NATIVE_IOS_PROFILE: 'app-profile',
          PO_NATIVE_IOS_WIDGET_PROFILE: 'widget-profile',
          PO_NATIVE_IOS_CODE_SIGN_IDENTITY: 'identity',
        },
      ],
      [
        'expo-widgets',
        {
          bundleIdentifier: 'ai.po.app.ExpoWidgetsTarget',
          groupIdentifier: 'group.ai.po.app',
          enablePushNotifications: true,
        },
      ],
    ]);
  });
});
