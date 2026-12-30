import { describe, expect, it } from 'vitest';

import {
  parseProfileBinding,
  parseProfileBrowserBinding,
  parseProfileVaultSecrets,
} from '../../../src/services/profileBinding';
import { inlineProfile, parseProfileSidecar, profileFromDraft } from '../../../src/services/profiles/core';

const SOCIAL_BROWSER_ORIGINS = [
  'https://x.com',
  'https://www.x.com',
  'https://twitter.com',
  'https://www.twitter.com',
  'https://reddit.com',
  'https://www.reddit.com',
  'https://linkedin.com',
  'https://www.linkedin.com',
  'https://facebook.com',
  'https://www.facebook.com',
  'https://instagram.com',
  'https://www.instagram.com',
  'https://tiktok.com',
  'https://www.tiktok.com',
  'https://youtube.com',
  'https://www.youtube.com',
  'https://accounts.google.com',
];
function binding() {
  return {
    provider: 'unsendbox',
    organizationId: 'org-a',
    mailboxId: 'mailbox-a',
    credentialRef: 'local-auth',
    secrets: {
      PASSWORD: { credentialId: 'credential-a', field: 'password', allowedOrigins: ['https://example.test'] },
    },
    browser: { profileName: 'worker-a', allowedOrigins: ['https://example.test'] },
  };
}

describe('profileBinding', () => {
  it('returns a deeply immutable detached metadata snapshot', () => {
    const input = binding();
    const parsed = parseProfileBinding(input);
    input.secrets.PASSWORD.credentialId = 'changed';
    input.secrets.PASSWORD.allowedOrigins.push('https://other.test');
    expect(parsed.secrets.PASSWORD).toEqual({
      credentialId: 'credential-a',
      field: 'password',
      purposes: ['browser'],
      allowedOrigins: ['https://example.test'],
    });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.secrets)).toBe(true);
    expect(Object.isFrozen(parsed.secrets.PASSWORD)).toBe(true);
    expect(Object.isFrozen(parsed.secrets.PASSWORD.allowedOrigins)).toBe(true);
    expect(Object.isFrozen(parsed.browser)).toBe(true);
    expect(Object.isFrozen(parsed.secrets.PASSWORD.purposes)).toBe(true);
  });

  it('adds shared social browser origins without widening any individual secret', () => {
    const input = binding();
    input.secrets.PASSWORD.allowedOrigins = ['https://x.com'];
    const parsed = parseProfileBinding(input);
    expect(parsed.browser?.allowedOrigins).toEqual(['https://example.test', ...SOCIAL_BROWSER_ORIGINS]);
    expect(parsed.secrets.PASSWORD?.allowedOrigins).toEqual(['https://x.com']);
    expect(input.browser.allowedOrigins).toEqual(['https://example.test']);
    expect(Object.isFrozen(parsed.browser?.allowedOrigins)).toBe(true);
    expect(parseProfileBinding(parsed)).toEqual(parsed);
    for (const origin of [
      'http://x.com',
      'https://x.com.evil.test',
      'https://login.x.com',
      'https://accounts.google.com.evil.test',
    ]) {
      expect(parsed.browser?.allowedOrigins).not.toContain(origin);
    }
  });

  it.each(['organizationId', 'mailboxId', 'credentialRef', 'provider'])('rejects incomplete %s', (key) => {
    expect(() => parseProfileBinding({ ...binding(), [key]: '' })).toThrow('reference');
    expect(() => parseProfileBinding({ ...binding(), [key]: undefined })).toThrow('reference');
  });

  it.each([
    'https://example.test/',
    'https://example.test/login',
    '*.example.test',
    'https://user:pass@example.test',
    'file:///tmp/profile',
    'data:text/plain,test',
    'http://example.test:80',
    'https://EXAMPLE.test',
  ])('rejects nonexact origin %s', (origin) => {
    const input = binding();
    input.secrets.PASSWORD.allowedOrigins = [origin];
    expect(() => parseProfileBinding(input)).toThrow('exact HTTP(S) origins');
  });

  it('rejects absent secret metadata, unsafe aliases, profile paths and browser origin mismatches', () => {
    expect(() => parseProfileBinding({ ...binding(), secrets: undefined })).toThrow('mapping');
    expect(() => parseProfileBinding({ ...binding(), secrets: { password: binding().secrets.PASSWORD } })).toThrow(
      'uppercase alias',
    );
    expect(() =>
      parseProfileBinding({ ...binding(), browser: { ...binding().browser, profileName: '../escape' } }),
    ).toThrow('safe browser profile');
    expect(() =>
      parseProfileBinding({ ...binding(), browser: { ...binding().browser, allowedOrigins: ['https://other.test'] } }),
    ).toThrow('secret origins');
    expect(() =>
      parseProfileBinding({ ...binding(), secrets: { PASSWORD: { credentialId: 'credential-a', field: 'password' } } }),
    ).toThrow('exact HTTP(S) origins');
  });

  it('rejects misplaced secret values without echoing them', () => {
    const canary = 'synthetic-secret-canary';
    for (const input of [
      { ...binding(), apiKey: canary },
      { ...binding(), secrets: { PASSWORD: { ...binding().secrets.PASSWORD, value: canary } } },
      { ...binding(), browser: { ...binding().browser, cookies: canary } },
    ]) {
      let error: unknown;
      try {
        parseProfileBinding(input);
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toContain('unsupported metadata');
      expect(String(error)).not.toContain(canary);
    }
  });

  it('accepts env and proxy purposes without origins and binds the browser mode and proxy alias', () => {
    const parsed = parseProfileBinding({
      ...binding(),
      secrets: {
        ...binding().secrets,
        API_KEY: { credentialId: 'credential-p', field: 'profileSecret:API_KEY', purposes: ['env'] },
        PROXY_URL: { credentialId: 'credential-p', field: 'profileSecret:PROXY_URL', purposes: ['proxy'] },
      },
      browser: { ...binding().browser, mode: 'stealth', proxySecret: 'PROXY_URL' },
    });

    expect(parsed.secrets.API_KEY).toEqual({
      credentialId: 'credential-p',
      field: 'profileSecret:API_KEY',
      purposes: ['env'],
      allowedOrigins: [],
    });
    expect(parsed.browser).toEqual({
      profileName: 'worker-a',
      allowedOrigins: ['https://example.test', ...SOCIAL_BROWSER_ORIGINS],
      mode: 'stealth',
      proxySecret: 'PROXY_URL',
    });
    expect(parseProfileBinding(parsed)).toEqual(parsed);
  });

  it.each([
    [{ purposes: [] }, 'purposes'],
    [{ purposes: ['shell'] }, 'purposes'],
    [{ purposes: ['env', 'env'] }, 'purposes'],
    [{ purposes: 'env' }, 'purposes'],
    [{ purposes: ['env'], allowedOrigins: ['https://example.test'] }, 'browser'],
    [{ field: 'profileSecret:lower' }, 'credential field'],
    [{ field: 'a:B:C' }, 'credential field'],
  ])('rejects invalid secret purpose metadata %j', (override, message) => {
    const input = { ...binding(), secrets: { PASSWORD: { ...binding().secrets.PASSWORD, ...override } } };

    expect(() => parseProfileBinding(input)).toThrow(message);
  });

  it('only checks browser-purpose secret origins against the browser binding', () => {
    const input = {
      ...binding(),
      secrets: { API_KEY: { credentialId: 'credential-p', field: 'profileSecret:API_KEY', purposes: ['env'] } },
      browser: { profileName: 'worker-a', allowedOrigins: ['https://other.test'] },
    };

    expect(parseProfileBinding(input).secrets.API_KEY?.purposes).toEqual(['env']);
  });

  it('clones and freezes browser identity metadata', () => {
    const fingerprint = { platform: 'windows', seed: 12345, required: true };
    const parsed = parseProfileBinding({
      ...binding(),
      browser: {
        ...binding().browser,
        mode: 'playwright',
        geoip: true,
        humanize: true,
        timezone: 'America/Chicago',
        locale: 'en-US',
        fingerprint,
      },
    });

    expect(parsed.browser).toEqual({
      profileName: 'worker-a',
      allowedOrigins: ['https://example.test', ...SOCIAL_BROWSER_ORIGINS],
      mode: 'playwright',
      geoip: true,
      humanize: true,
      timezone: 'America/Chicago',
      locale: 'en-US',
      fingerprint,
    });
    expect(parsed.browser?.fingerprint).not.toBe(fingerprint);
    expect(Object.isFrozen(parsed.browser?.fingerprint)).toBe(true);
    expect(parseProfileBinding(parsed)).toEqual(parsed);
  });

  it.each([
    [{ mode: 'vm' }, 'mode'],
    [{ proxySecret: 'MISSING' }, 'proxySecret'],
    [{ proxySecret: 'PASSWORD' }, 'proxySecret'],
    [{ geoip: 'yes' }, 'geoip'],
    [{ humanize: 'true' }, 'humanize must be a boolean'],
    [{ timezone: 'Mars/Olympus' }, 'IANA timezone'],
    [{ locale: 'not a locale' }, 'BCP 47 locale'],
    [{ fingerprint: { platform: 'linux' } }, 'platform'],
    [{ fingerprint: { seed: 42 } }, 'seed'],
    [{ fingerprint: { seed: 12345.5 } }, 'seed'],
    [{ fingerprint: { required: 'true' } }, 'required'],
    [{ fingerprint: { userAgent: 'x' } }, 'unsupported metadata'],
    [{ mode: 'extension', fingerprint: { required: true } }, 'playwright mode'],
  ])('rejects invalid browser binding %j', (override, message) => {
    const input = { ...binding(), browser: { ...binding().browser, ...override } };

    expect(() => parseProfileBinding(input)).toThrow(message);
  });

  it('never echoes a rejected identity value', () => {
    const secret = 'user:hunter2@proxy.test';
    for (const browser of [{ timezone: secret }, { locale: secret }, { fingerprint: { platform: secret } }]) {
      const input = { ...binding(), browser: { ...binding().browser, ...browser } };
      expect(() => parseProfileBinding(input)).toThrow(
        expect.objectContaining({ message: expect.not.stringContaining('hunter2') }),
      );
    }
  });
});

const vaultAliases = () => ({
  PASSWORD: {
    vault: { namespace: 'logins', key: 'example', field: 'password' },
    purposes: ['browser', 'input'],
    allowedOrigins: ['https://example.test'],
    allowedTargets: { ios: ['com.example.app'], computer: ['com.example.desktop'] },
  },
});

describe('scoped input secret metadata', () => {
  it('clones and freezes vault metadata and round trips it without reading a secret', () => {
    const input = vaultAliases();
    const parsed = parseProfileVaultSecrets(input);
    input.PASSWORD.allowedTargets.ios.push('com.evil.app');
    input.PASSWORD.vault.key = 'changed';
    expect(parsed.PASSWORD?.vault.key).toBe('example');
    expect(parsed.PASSWORD?.allowedTargets?.ios).toEqual(['com.example.app']);
    expect(Object.isFrozen(parsed.PASSWORD?.vault)).toBe(true);
    expect(Object.isFrozen(parsed.PASSWORD?.allowedTargets?.ios)).toBe(true);
    expect(parseProfileVaultSecrets(parsed)).toEqual(parsed);
  });

  it('supports provider input purposes without widening browser or env delivery', () => {
    const parsed = parseProfileBinding({
      ...binding(),
      secrets: {
        TOKEN: { credentialId: 'a', field: 'token', purposes: ['input'], allowedTargets: { ios: ['com.example.app'] } },
      },
    });
    expect(parsed.secrets.TOKEN).toMatchObject({
      purposes: ['input'],
      allowedOrigins: [],
      allowedTargets: { ios: ['com.example.app'] },
    });
    expect(parseProfileBinding(parsed)).toEqual(parsed);
  });

  it.each([
    { purposes: ['input'], allowedTargets: undefined, allowedOrigins: [] },
    { allowedTargets: {} },
    { allowedTargets: { ios: [] } },
    { allowedTargets: { ios: ['*'] } },
    { allowedTargets: { ios: ['com.example.*'] } },
    { allowedTargets: { browser: ['com.example.app'] } },
    { purposes: ['browser'] },
    { purposes: ['env'] },
    { vault: { namespace: 'logins', key: 'a', field: '__proto__' } },
    { vault: { namespace: 'logins', key: 'a', field: 'constructor' } },
    { vault: { namespace: 'logins', key: '' } },
    { vault: { namespace: 'INVALID', key: 'a' } },
    { vault: { namespace: 'logins', key: 'a\n' } },
    { vault: { namespace: 'logins', key: 'a', value: 'SECRET-CANARY' } },
    { value: 'SECRET-CANARY' },
  ])('rejects malformed or overbroad vault grants without leaking values', (override) => {
    try {
      parseProfileVaultSecrets({ PASSWORD: { ...vaultAliases().PASSWORD, ...override } });
      expect.fail('Expected invalid metadata rejection');
    } catch (error) {
      expect(String(error)).not.toContain('SECRET-CANARY');
      expect(String(error)).not.toContain('Expected invalid');
    }
  });

  it('accepts exact vault keys containing spaces without treating them as paths', () => {
    const parsed = parseProfileVaultSecrets({
      TOKEN: {
        vault: { namespace: 'logins', key: 'Example login / personal' },
        purposes: ['browser'],
        allowedOrigins: ['https://example.test'],
      },
    });
    expect(parsed.TOKEN?.vault.key).toBe('Example login / personal');
  });

  it('loads aliases through sidecars, explicit entries and inline profiles', () => {
    const secrets = vaultAliases();
    const sidecar = parseProfileSidecar('a', JSON.stringify({ version: 1, secrets }));
    const inline = inlineProfile({ name: 'a', source: 'fixture', files: { 'profile.md': 'Fixture' }, secrets });
    const explicit = profileFromDraft(
      {
        name: 'a',
        persona: 'agents/a',
        personaPath: '/fixture/agents/a',
        lexicalRoots: ['/fixture/agents'],
        value: { secrets },
      },
      '/fixture',
      {},
    );
    expect(sidecar.secrets).toEqual(parseProfileVaultSecrets(secrets));
    expect(inline.secrets).toEqual(sidecar.secrets);
    expect(explicit.secrets).toEqual(sidecar.secrets);
  });

  it.each(['{{ secrets.TOKEN }}', '{{secret.TOKEN}}', '${ secrets.TOKEN }'])(
    'refuses secret aliases in nonsecret env: %s',
    (TOKEN) => {
      expect(() =>
        inlineProfile({ name: 'a', source: 'fixture', files: { 'profile.md': 'Fixture' }, env: { TOKEN } }),
      ).toThrow('cannot contain secret aliases');
    },
  );
});

it('validates standalone browser metadata like integrated browser metadata', () => {
  const input = binding().browser;
  const parsed = parseProfileBrowserBinding(input);
  input.allowedOrigins.length = 0;
  expect(parsed).toEqual(parseProfileBinding(binding()).browser);
  expect(Object.isFrozen(parsed)).toBe(true);
  expect(Object.isFrozen(parsed.allowedOrigins)).toBe(true);
  expect(() => parseProfileBrowserBinding({ ...input, mode: 'unknown' }, 'Patch')).toThrow('Patch.mode');
  expect(() => parseProfileBrowserBinding({ ...binding().browser, secrets: {} })).toThrow();
});
