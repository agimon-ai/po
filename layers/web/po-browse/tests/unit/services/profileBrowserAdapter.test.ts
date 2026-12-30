import { PROFILE_SOCIAL_BROWSER_ORIGINS } from '@agimon-ai/po-config/profiles';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BROWSE_PROFILE_RUNTIME_CONTRACT } from '../../../src/schemas/contracts';
import { createProfileBrowser } from '../../../src/services/profileBrowserAdapter';
import type { ProfileBrowserView, ProfileRuntimeView } from '../../../src/services/profileBrowserAdapter/type';

const BROWSER: ProfileBrowserView = { profileName: 'shop', allowedOrigins: ['https://shop.example'] };

function fakeRuntime(browser: ProfileBrowserView | null = BROWSER, env?: Record<string, string>) {
  const controller = new AbortController();
  let generation = 1;
  const runtime = {
    readSelection: vi.fn(() => ({
      profileName: 'acme',
      integration: browser ? { browser } : undefined,
      env,
      generation,
      signal: controller.signal,
    })),
    resolveSecret: vi.fn(async () => 'hunter2'),
    resolveProxySecret: vi.fn(async () => 'http://user:p%40ss@proxy.example:8080'),
  } satisfies ProfileRuntimeView;
  return { runtime, controller, bump: () => (generation += 1) };
}

describe('profileBrowserAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('profile runtime contract', () => {
    it('resolves po/profile-runtime by name from the session scope', async () => {
      // Arrange
      const { runtime } = fakeRuntime();
      const scope = await PoServerScope.open('session');
      expect(scope.resolve(BROWSE_PROFILE_RUNTIME_CONTRACT)).toBeUndefined();
      await scope.bind(BROWSE_PROFILE_RUNTIME_CONTRACT, runtime);

      // Act
      const result = scope.resolve(BROWSE_PROFILE_RUNTIME_CONTRACT);

      // Assert
      expect(BROWSE_PROFILE_RUNTIME_CONTRACT.name).toBe('po/profile-runtime');
      expect(result).toBe(runtime);
      await scope.dispose();
    });
  });

  describe('policy', () => {
    it('refuses hosted credentials without originating operation evidence, including detached runs', async () => {
      const { runtime } = fakeRuntime(null);
      const selected = runtime.readSelection();
      const hosted: ProfileRuntimeView = {
        ...runtime,
        readSelection: () => ({ ...selected, credentialOrigins: ['https://registry.example'] }),
      };
      const cancellation = new AbortController().signal;
      const policy = createProfileBrowser(() => hosted).policy(cancellation)!;
      await expect(policy.resolveSecret('TOKEN', 'https://registry.example', policy.signal)).rejects.toThrow(
        'operation is unavailable',
      );
      expect(runtime.resolveSecret).not.toHaveBeenCalled();
    });

    it('uses hosted metadata origins and retains the exact invocation signal separately from cancellation composites', async () => {
      const { runtime } = fakeRuntime(null);
      const selected = runtime.readSelection();
      const hosted: ProfileRuntimeView = {
        ...runtime,
        readSelection: () => ({ ...selected, credentialOrigins: ['https://registry.example'] }),
      };
      const invocation = new AbortController().signal;
      const cancellation = AbortSignal.any([invocation, new AbortController().signal]);
      const policy = createProfileBrowser(() => hosted).policy(cancellation, invocation)!;
      expect(policy.allowedOrigins).toContain('https://registry.example');
      expect(policy.signal).not.toBe(invocation);
      await policy.resolveSecret('TOKEN', 'https://registry.example', policy.signal);
      expect(runtime.resolveSecret).toHaveBeenCalledWith('TOKEN', {
        origin: 'https://registry.example',
        signal: policy.signal,
        operationSignal: invocation,
      });
    });
    it('is undefined without a runtime and allows env without a browser binding', () => {
      // Arrange
      const unbound = fakeRuntime(null).runtime;

      // Act
      const none = createProfileBrowser(() => undefined).policy(new AbortController().signal);
      const noBinding = createProfileBrowser(() => unbound).policy(new AbortController().signal);

      // Assert
      expect(none).toBeUndefined();
      expect(noBinding?.allowedOrigins).toEqual(PROFILE_SOCIAL_BROWSER_ORIGINS);
    });

    it('uses vault alias origins only without an integration browser binding', () => {
      const { runtime } = fakeRuntime(null, { USER: 'Ada' });
      const base = runtime.readSelection();
      const secrets = { PASS: { purposes: ['browser'], allowedOrigins: ['https://vault.example'] } };
      const vaultRuntime: ProfileRuntimeView = { ...runtime, readSelection: () => ({ ...base, secrets }) };
      const unbound = createProfileBrowser(() => vaultRuntime).policy(new AbortController().signal);
      expect(unbound?.allowedOrigins).toEqual(['https://vault.example', ...PROFILE_SOCIAL_BROWSER_ORIGINS]);
      expect(unbound?.readEnv('USER')).toBe('Ada');
      const bound: ProfileRuntimeView = {
        ...vaultRuntime,
        readSelection: () => ({ ...base, secrets, integration: { browser: BROWSER } }),
      };
      expect(createProfileBrowser(() => bound).policy(new AbortController().signal)?.allowedOrigins).toEqual([
        ...BROWSER.allowedOrigins,
        ...PROFILE_SOCIAL_BROWSER_ORIGINS,
      ]);
    });

    it('maps the binding, generation, env and secret resolution', async () => {
      // Arrange
      const { runtime, bump } = fakeRuntime(BROWSER, { USER: 'ops@example.com' });
      const signal = new AbortController().signal;

      // Act
      const policy = createProfileBrowser(() => runtime).policy(signal);
      const secret = await policy?.resolveSecret('password', 'https://shop.example', signal);
      bump();

      // Assert
      expect(policy?.allowedOrigins).toEqual(['https://shop.example', ...PROFILE_SOCIAL_BROWSER_ORIGINS]);
      expect(policy?.generation).toBe(1);
      expect(policy?.currentGeneration()).toBe(2);
      expect(policy?.readEnv('USER')).toBe('ops@example.com');
      expect(policy?.readEnv('toString')).toBeUndefined();
      expect(secret).toBe('hunter2');
      expect(runtime.resolveSecret).toHaveBeenCalledWith('password', { origin: 'https://shop.example', signal });
    });

    it.each([BROWSER, null])(
      'keeps shared origins exact and delegates per-secret authorization with browser binding %j',
      async (binding) => {
        const { runtime } = fakeRuntime(binding);
        runtime.resolveSecret.mockRejectedValue(new Error('Profile secret origin is not allowed'));
        const profile = createProfileBrowser(() => runtime);
        profile.opened();
        const policy = profile.policy(new AbortController().signal)!;
        expect(policy.allowedOrigins).toContain('https://x.com');
        expect(policy.allowedOrigins).toContain('https://www.reddit.com');
        expect(new Set(policy.allowedOrigins).size).toBe(policy.allowedOrigins.length);
        expect(policy.allowedOrigins).not.toContain('https://x.com.evil.test');
        await expect(policy.resolveSecret('REDDIT_PASSWORD', 'https://x.com', policy.signal)).rejects.toThrow('origin');
        expect(runtime.resolveSecret).toHaveBeenCalledWith('REDDIT_PASSWORD', {
          origin: 'https://x.com',
          signal: policy.signal,
        });
        expect(profile.stale).toBe(false);
      },
    );

    it('aborts when either the selection or the call aborts', () => {
      // Arrange
      const { runtime, controller } = fakeRuntime();
      const policy = createProfileBrowser(() => runtime).policy(new AbortController().signal);

      // Act
      controller.abort();

      // Assert
      expect(policy?.signal.aborted).toBe(true);
    });
  });

  describe('lock and redaction', () => {
    it('locks and redacts once a resolved value is reported', () => {
      // Arrange
      const { runtime } = fakeRuntime();
      const profile = createProfileBrowser(() => runtime);
      const policy = profile.policy(new AbortController().signal);

      // Act
      const before = profile.locked;
      policy?.onResolved('hunter2');
      policy?.onResolved('');

      // Assert
      expect(before).toBe(false);
      expect(profile.locked).toBe(true);
      expect(profile.redact('pw hunter2 and hunter2')).toBe('pw [redacted] and [redacted]');
    });

    it('unlocks on release but keeps redacting the resolved value', () => {
      // Arrange
      const { runtime } = fakeRuntime();
      const profile = createProfileBrowser(() => runtime);
      profile.policy(new AbortController().signal)?.onResolved('hunter2');

      // Act
      profile.released();

      // Assert
      expect(profile.locked).toBe(false);
      expect(profile.redact('pw hunter2')).toBe('pw [redacted]');
    });
    it('redacts URL, form, JSON and base64 encodings of a resolved value', () => {
      // Arrange
      const { runtime } = fakeRuntime();
      const profile = createProfileBrowser(() => runtime);
      const value = 'p@ss w"rd';

      // Act
      profile.policy(new AbortController().signal)?.onResolved(value);
      const text = [
        value,
        encodeURIComponent(value),
        encodeURIComponent(value).replace(/%20/gu, '+'),
        JSON.stringify(value),
        btoa(value),
      ].join(' | ');

      // Assert
      expect(profile.redact(text)).toBe('[redacted] | [redacted] | [redacted] | "[redacted]" | [redacted]');
    });
  });

  describe('generation fence', () => {
    it('is stale only after pages were opened under an earlier selection', () => {
      // Arrange
      const { runtime, bump } = fakeRuntime();
      const profile = createProfileBrowser(() => runtime);

      // Act
      bump();
      const beforeOpen = profile.stale;
      profile.opened();
      const afterOpen = profile.stale;
      bump();
      const afterChange = profile.stale;

      // Assert
      expect(beforeOpen).toBe(false);
      expect(afterOpen).toBe(false);
      expect(afterChange).toBe(true);
    });

    it('is stale when a profile is selected after unbound pages were opened', () => {
      // Arrange
      const { runtime } = fakeRuntime();
      let current: ProfileRuntimeView | undefined;
      const profile = createProfileBrowser(() => current);

      // Act
      profile.opened();
      current = runtime;

      // Assert
      expect(profile.stale).toBe(true);
    });
  });

  describe('launchInput', () => {
    it('enriches before direct launch and revokes standalone pages and policy with the overlay', async () => {
      const { runtime } = fakeRuntime(null);
      const overlay = new AbortController();
      let browser: ProfileBrowserView | undefined;
      const plugin = {
        ...runtime,
        ensureEnriched: vi.fn(async () => {
          browser = BROWSER;
        }),
        readSelection: () => ({ ...runtime.readSelection(), browser, browserSignal: overlay.signal }),
      };
      const invalidate = vi.fn();
      const profile = createProfileBrowser(() => plugin, invalidate);
      const signal = new AbortController().signal;
      await expect(profile.launchInput({}, signal)).resolves.toMatchObject({ profileName: 'shop' });
      expect(plugin.ensureEnriched).toHaveBeenCalledWith({ reason: 'browser-launch', signal });
      profile.opened();
      const policy = profile.policy(signal)!;
      expect(policy.allowedOrigins).toContain(BROWSER.allowedOrigins[0]);
      overlay.abort();
      expect(policy.signal.aborted).toBe(true);
      expect(profile.stale).toBe(true);
      expect(invalidate).toHaveBeenCalledOnce();
    });

    it('rejects cancellation and base replacement during enrichment before proxy resolution', async () => {
      const { runtime, bump } = fakeRuntime({ ...BROWSER, proxySecret: 'PROXY' });
      const call = new AbortController();
      const plugin = {
        ...runtime,
        ensureEnriched: vi.fn(async () => {
          call.abort();
        }),
      };
      const profile = createProfileBrowser(() => plugin);
      await expect(profile.launchInput({}, call.signal)).rejects.toThrow();
      plugin.ensureEnriched.mockImplementationOnce(async () => {
        bump();
      });
      await expect(profile.launchInput({}, new AbortController().signal)).rejects.toThrow('profile changed');
      expect(runtime.resolveProxySecret).not.toHaveBeenCalled();
    });

    it('uses a late binding from any provider without requiring one for mail-only profiles', async () => {
      const { runtime } = fakeRuntime(null);
      let browser: typeof BROWSER | undefined;
      const plugin = {
        ...runtime,
        readSelection: () => ({ ...runtime.readSelection(), integration: { browser } }),
      };
      const profile = createProfileBrowser(() => plugin);
      const signal = new AbortController().signal;
      const input = { url: 'https://shop.example' };
      expect(await profile.launchInput(input, signal)).toBe(input);
      browser = BROWSER;
      expect(await profile.launchInput(input, signal)).toMatchObject({ profileName: BROWSER.profileName });
    });
    it('returns the input unchanged without a browser binding', async () => {
      // Arrange
      const input = { url: 'https://shop.example' };

      // Act
      const result = await createProfileBrowser(() => undefined).launchInput(input, new AbortController().signal);

      // Assert
      expect(result).toBe(input);
    });

    it('applies the profile name and mode', async () => {
      // Arrange
      const { runtime } = fakeRuntime({ ...BROWSER, mode: 'extension' });

      // Act
      const result = await createProfileBrowser(() => runtime).launchInput({ url: 'x' }, new AbortController().signal);

      // Assert
      expect(result).toEqual({ url: 'x', profileName: 'shop', mode: 'extension', headless: false });
    });

    it('accepts explicit headed launches and refuses headless profile launches', async () => {
      const { runtime } = fakeRuntime();
      const profile = createProfileBrowser(() => runtime);
      const signal = new AbortController().signal;

      await expect(profile.launchInput({ headless: false }, signal)).resolves.toEqual({
        profileName: 'shop',
        headless: false,
      });
      await expect(profile.launchInput({ headless: true }, signal)).rejects.toThrow(
        'browser.launch headless conflicts with the session profile',
      );
    });

    it('preserves headless requests without a profile browser binding', async () => {
      const input = { headless: true };
      const signal = new AbortController().signal;
      await expect(createProfileBrowser(() => undefined).launchInput(input, signal)).resolves.toBe(input);
      await expect(createProfileBrowser(() => fakeRuntime(null).runtime).launchInput(input, signal)).resolves.toBe(
        input,
      );
    });
    it('rejects a conflicting profile name or mode', async () => {
      // Arrange
      const profile = createProfileBrowser(() => fakeRuntime({ ...BROWSER, mode: 'playwright' }).runtime);
      const signal = new AbortController().signal;

      // Act
      const profileName = profile.launchInput({ profileName: 'other' }, signal);
      const mode = profile.launchInput({ mode: 'extension' }, signal);

      // Assert
      await expect(profileName).rejects.toThrow('browser.launch profileName conflicts with the session profile');
      await expect(mode).rejects.toThrow('browser.launch mode conflicts with the session profile');
    });

    it('applies the profile identity as launch defaults', async () => {
      // Arrange
      const fingerprint = { platform: 'windows' as const, seed: 12345, required: true };
      const { runtime } = fakeRuntime({
        ...BROWSER,
        mode: 'playwright',
        geoip: true,
        timezone: 'America/Chicago',
        locale: 'en-US',
        fingerprint,
      });

      // Act
      const result = await createProfileBrowser(() => runtime).launchInput(
        { timezone: 'America/Chicago' },
        new AbortController().signal,
      );

      // Assert
      expect(result).toEqual({
        profileName: 'shop',
        headless: false,
        mode: 'playwright',
        geoip: true,
        timezone: 'America/Chicago',
        locale: 'en-US',
        fingerprint,
      });
      expect(result.fingerprint).not.toBe(fingerprint);
    });

    it('defaults to profile humanization but preserves an explicit false', async () => {
      const profile = createProfileBrowser(
        () => fakeRuntime({ ...BROWSER, mode: 'playwright', humanize: true }).runtime,
      );
      const signal = new AbortController().signal;

      await expect(profile.launchInput({}, signal)).resolves.toMatchObject({ humanize: true });
      await expect(profile.launchInput({ humanize: false }, signal)).resolves.toMatchObject({ humanize: false });
    });
    it('rejects a conflicting identity or a caller fingerprint', async () => {
      // Arrange
      const profile = createProfileBrowser(
        () =>
          fakeRuntime({ ...BROWSER, geoip: true, timezone: 'America/Chicago', locale: 'en-US', fingerprint: {} })
            .runtime,
      );
      const signal = new AbortController().signal;

      // Act
      const geoip = profile.launchInput({ geoip: false }, signal);
      const timezone = profile.launchInput({ timezone: 'Australia/Sydney' }, signal);
      const locale = profile.launchInput({ locale: 'en-AU' }, signal);
      const fingerprint = profile.launchInput({ fingerprint: {} }, signal);

      // Assert
      await expect(geoip).rejects.toThrow('browser.launch geoip conflicts with the session profile');
      await expect(timezone).rejects.toThrow('browser.launch timezone conflicts with the session profile');
      await expect(locale).rejects.toThrow('browser.launch locale conflicts with the session profile');
      await expect(fingerprint).rejects.toThrow('browser.launch fingerprint is set by the session profile');
    });
    it('resolves the proxy secret into proxy fields and redacts its credentials', async () => {
      // Arrange
      const { runtime } = fakeRuntime({ ...BROWSER, proxySecret: 'egress' });
      const profile = createProfileBrowser(() => runtime);

      // Act
      const result = await profile.launchInput({}, new AbortController().signal);

      // Assert
      expect(result.proxy).toEqual({ server: 'http://proxy.example:8080', username: 'user', password: 'p@ss' });
      expect(profile.redact('auth p@ss or p%40ss')).toBe('auth [redacted] or [redacted]');
      expect(profile.locked).toBe(false);
    });

    it('rejects a caller proxy and a proxy secret that is not a URL', async () => {
      // Arrange
      const { runtime } = fakeRuntime({ ...BROWSER, proxySecret: 'egress' });
      const profile = createProfileBrowser(() => runtime);
      const signal = new AbortController().signal;

      // Act
      const callerProxy = profile.launchInput({ proxy: true }, signal);
      runtime.resolveProxySecret.mockResolvedValueOnce('not a url');
      const badSecret = profile.launchInput({}, signal);

      // Assert
      await expect(callerProxy).rejects.toThrow('browser.launch proxy is set by the session profile');
      await expect(badSecret).rejects.toThrow('Profile proxy secret is not a proxy URL');
    });
  });
});

it('rejects unknown resources, managed storage aliases and conflicting launch options before resolving credentials', async () => {
  const { runtime } = fakeRuntime({ ...BROWSER, proxySecret: 'PROXY' });
  const profile = createProfileBrowser(() => ({
    ...runtime,
    readBrowserResources: () => ({ search: { mode: 'extension', profileName: 'po-shared-search' } }),
  }));
  const { signal } = new AbortController();
  for (const input of [
    { resource: 'other' },
    { resource: 'constructor' },
    { resource: 'search', mode: 'stealth' },
    { resource: 'search', proxy: true },
    { resource: 'search', profileName: 'shop' },
    { resource: 'search', fingerprint: {} },
    { profileName: '../PO-SHARED-search' },
    { strictChromeForTesting: true },
  ]) {
    await expect(profile.launchInput(input, signal)).rejects.toThrow();
  }
  expect(runtime.resolveProxySecret).not.toHaveBeenCalled();
});
