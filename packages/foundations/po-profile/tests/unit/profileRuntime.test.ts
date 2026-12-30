import type {
  ProfileIntegrationBinding,
  ProfileSecretReference,
  ProfileVaultSecretReference,
} from '@agimon-ai/po-config/profiles';
import { PoHeadlessPromptAdmissionError } from '@agimon-ai/po-core/headless';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_PROMPT_ADMISSION_CONTRACT, PO_PROMPT_ADMISSION_SERVICE } from '@agimon-ai/po-core/promptAdmission';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { type PoWorkflowExpectedIdentity } from '@agimon-ai/po-core/workflow';
import { Context, Effect, Logger, References } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { PROFILE_RUNTIME_SERVICE } from '../../src/constants/profileRuntime';
import {
  assertProfileReady,
  assertRequiredProfileReady,
} from '../../src/extensions/workspaces/sessions/(backend)/_lib/profileServer';
import { createProfileRuntime, PROFILE_RUNTIME_CONTRACT } from '../../src/services/profileRuntime';
import type {
  ProfileProviderFactory,
  ProfileRuntime,
  ProfileRuntimeSnapshot,
  ProfileSecretResolver,
} from '../../src/services/profileRuntime/type';
import { mountSessionRoot, testHost, TestScope } from '../support/routeHarness';

const testInvocation: typeof PoInvocation.Service = {
  runExit: (program, options) => Effect.runPromiseExit(program, options),
};

vi.mock('@agimon-ai/po-config/profiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/profiles')>()),
  discoverProfilesAsync: async () => ({
    profiles: [],
    management: () => {
      throw new Error('Management metadata unavailable');
    },
  }),
}));

const ORIGIN = 'https://example.test';
const SECRET = 'synthetic-runtime-secret-canary';

function binding(mailboxId = 'mailbox-a'): ProfileIntegrationBinding {
  return {
    provider: 'unsendbox',
    organizationId: 'org-a',
    mailboxId,
    credentialRef: 'local-auth',
    secrets: {
      PASSWORD: {
        credentialId: `${mailboxId}-credential`,
        field: 'password',
        purposes: ['browser'],
        allowedOrigins: [ORIGIN],
      },
      PROXY_URL: { credentialId: `${mailboxId}-proxy`, field: 'url', purposes: ['proxy'], allowedOrigins: [] },
      API_KEY: { credentialId: `${mailboxId}-api`, field: 'key', purposes: ['env'], allowedOrigins: [] },
    },
    browser: { profileName: mailboxId, allowedOrigins: [ORIGIN], proxySecret: 'PROXY_URL' },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((fulfill, fail) => {
    resolve = fulfill;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function loggedRuntime() {
  const warnings: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === 'Warn') warnings.push(message);
  });
  const context = Context.make(Logger.CurrentLoggers, new Set([logger])).pipe(
    Context.add(References.MinimumLogLevel, 'Warn'),
  );
  return { service: runtime(Effect.runSyncWith(context)), warnings };
}

function runtime(runLog?: (effect: Effect.Effect<void>) => void) {
  return createProfileRuntime({
    ...(runLog ? { runLog } : {}),
    profileName: 'a',
    readBinding: (profile) => (profile === 'persona' ? undefined : binding(`mailbox-${profile}`)),
  });
}

function connection(value = SECRET) {
  return {
    resolveSecret: vi.fn(async (_reference: ProfileSecretReference, _signal: AbortSignal) => value),
    dispose: vi.fn(async () => {}),
  };
}

async function spinUntil(predicate: () => boolean) {
  for (let i = 0; i < 20; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  expect(predicate()).toBe(true);
}

describe('session profile runtime', () => {
  it('keeps persona-only profiles compatible and refuses missing or mismatched providers', async () => {
    const service = runtime();
    await expect(service.ready()).rejects.toThrow('unavailable');
    await expect(service.attachProvider('other', async () => connection())).rejects.toThrow('unavailable');
    await service.select('persona');
    await service.ready();
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).rejects.toThrow('alias is unavailable');
    await service.dispose();
  });

  it('resolves only declared aliases at exact permitted origins and never stores the value', async () => {
    const service = runtime();
    const resolver = connection();
    const detach = await service.attachProvider('unsendbox', async () => resolver);
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).resolves.toBe(SECRET);
    expect(resolver.resolveSecret.mock.calls[0]?.[0]).toEqual(binding().secrets.PASSWORD);
    await expect(service.resolveSecret('PASSWORD', { origin: 'https://example.test/login' })).rejects.toThrow('origin');
    await expect(service.resolveSecret('PASSWORD', { origin: 'https://evil.test' })).rejects.toThrow('origin');
    await expect(service.resolveSecret('UNKNOWN', { origin: ORIGIN })).rejects.toThrow('alias');
    await expect(service.resolveSecret('toString', { origin: ORIGIN })).rejects.toThrow('alias');
    expect(resolver.resolveSecret).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(service.readSelection())).not.toContain(SECRET);
    await detach();
    await detach();
    await expect(service.ready()).rejects.toThrow('unavailable');
    expect(resolver.dispose).toHaveBeenCalledTimes(1);
    await service.dispose();
  });

  it.each([
    'https://x.com',
    'https://reddit.com',
    'https://linkedin.com',
    'https://facebook.com',
    'https://instagram.com',
    'https://tiktok.com',
    'https://youtube.com',
  ])('uses a new alias at %s without retiring the selected browser generation', async (origin) => {
    let current = binding();
    const service = createProfileRuntime({ profileName: 'a', readBinding: () => current });
    const resolver = connection();
    const factory = vi.fn(async () => resolver);
    await service.attachProvider('unsendbox', factory);
    const selected = service.readSelection();
    current = {
      ...current,
      secrets: {
        ...current.secrets,
        NEW_PASSWORD: { ...current.secrets.PASSWORD!, credentialId: 'new-credential', allowedOrigins: [origin] },
      },
    };

    expect(selected.integration?.browser?.allowedOrigins).toContain(origin);
    await expect(service.resolveSecret('NEW_PASSWORD', { origin })).resolves.toBe(SECRET);
    expect(resolver.resolveSecret).toHaveBeenLastCalledWith(current.secrets.NEW_PASSWORD, expect.any(AbortSignal));
    expect(service.readSelection()).toBe(selected);
    expect(selected.signal.aborted).toBe(false);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(resolver.dispose).not.toHaveBeenCalled();
    await expect(service.resolveSecret('NEW_PASSWORD', { origin: ORIGIN })).rejects.toThrow('origin');
    await expect(service.resolveSecret('NEW_PASSWORD', { origin: 'https://www.linkedin.com' })).rejects.toThrow(
      'origin',
    );
    await service.dispose();
  });

  it('applies updated alias origins and removals without reloading the selected profile', async () => {
    let current = binding();
    const service = createProfileRuntime({ profileName: 'a', readBinding: () => current });
    const resolver = connection();
    await service.attachProvider('unsendbox', async () => resolver);
    current = {
      ...current,
      secrets: { ...current.secrets, PASSWORD: { ...current.secrets.PASSWORD!, allowedOrigins: ['https://new.test'] } },
      browser: { ...current.browser!, allowedOrigins: [ORIGIN, 'https://new.test'] },
    };
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).rejects.toThrow('origin');
    await expect(service.resolveSecret('PASSWORD', { origin: 'https://new.test' })).resolves.toBe(SECRET);
    current = { ...current, secrets: { PROXY_URL: current.secrets.PROXY_URL! } };
    await expect(service.resolveSecret('PASSWORD', { origin: 'https://new.test' })).rejects.toThrow('alias');
    await service.dispose();
  });

  it.each(['removed', 'restricted', 'replaced'] as const)('discards an in-flight alias that was %s', async (change) => {
    let current = binding();
    const service = createProfileRuntime({ profileName: 'a', readBinding: () => current });
    const pending = deferred<string>();
    const resolve = vi.fn(async () => pending.promise);
    await service.attachProvider('unsendbox', async () => ({ resolveSecret: resolve, dispose: async () => {} }));
    const operation = service.resolveSecret('PASSWORD', { origin: ORIGIN });
    const rejected = expect(operation).rejects.toThrow('invalidated');
    await spinUntil(() => resolve.mock.calls.length === 1);
    const replacement = { ...current.secrets.PASSWORD! };
    if (change === 'restricted') replacement.allowedOrigins = ['https://new.test'];
    if (change === 'replaced') replacement.credentialId = 'replacement';
    current = {
      ...current,
      secrets:
        change === 'removed'
          ? { PROXY_URL: current.secrets.PROXY_URL! }
          : { ...current.secrets, PASSWORD: replacement },
      browser: { ...current.browser!, allowedOrigins: [ORIGIN, 'https://new.test'] },
    };
    pending.resolve(SECRET);
    await rejected;
    await service.dispose();
  });

  it('keeps the selected browser identity pinned while refreshing aliases', async () => {
    let current = binding();
    const service = createProfileRuntime({ profileName: 'a', readBinding: () => current });
    await service.attachProvider('unsendbox', async () => connection());
    const selected = service.readSelection();
    current = {
      ...current,
      browser: { ...current.browser!, profileName: 'replacement-browser', timezone: 'America/Chicago', geoip: true },
    };
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).resolves.toBe(SECRET);
    expect(service.readSelection()).toBe(selected);
    expect(service.readSelection().integration?.browser).toEqual(selected.integration?.browser);
    await service.dispose();
  });

  it.each(['provider', 'organizationId', 'mailboxId', 'credentialRef'] as const)(
    'fails closed when the selected %s changes or disappears',
    async (key) => {
      let current: ProfileIntegrationBinding | undefined = binding();
      const service = createProfileRuntime({ profileName: 'a', readBinding: () => current });
      const resolver = connection();
      await service.attachProvider('unsendbox', async () => resolver);
      current = { ...current!, [key]: 'other-identity' };
      await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).rejects.toThrow('invalidated');
      current = undefined;
      await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).rejects.toThrow('invalidated');
      expect(resolver.resolveSecret).not.toHaveBeenCalled();
      await service.dispose();
    },
  );

  it('refuses non-browser aliases at any origin and resolves the proxy only through its host-only method', async () => {
    const service = runtime();
    const resolver = connection();
    await service.attachProvider('unsendbox', async () => resolver);
    await expect(service.resolveSecret('API_KEY', { origin: ORIGIN })).rejects.toThrow('alias is unavailable');
    await expect(service.resolveSecret('PROXY_URL', { origin: ORIGIN })).rejects.toThrow('alias is unavailable');
    expect(resolver.resolveSecret).not.toHaveBeenCalled();
    await expect(service.resolveProxySecret()).resolves.toBe(SECRET);
    expect(resolver.resolveSecret.mock.calls[0]?.[0]).toEqual(binding().secrets.PROXY_URL);
    await service.dispose();
  });

  it('refuses the proxy when the binding names no proxy secret', async () => {
    const service = createProfileRuntime({
      profileName: 'a',
      readBinding: () => ({ ...binding(), browser: { profileName: 'mailbox-a', allowedOrigins: [ORIGIN] } }),
    });
    const resolver = connection();
    await service.attachProvider('unsendbox', async () => resolver);
    await expect(service.resolveProxySecret()).rejects.toThrow('proxy is not configured');
    expect(resolver.resolveSecret).not.toHaveBeenCalled();
    await service.dispose();
  });

  it.each(['API_KEY', 'MISSING'])('rejects a binding whose proxy alias %s is not proxy-purpose', (proxySecret) => {
    const readBinding = () => ({ ...binding(), browser: { ...binding().browser!, proxySecret } });
    expect(() => createProfileRuntime({ profileName: 'a', readBinding })).toThrow('proxy-purpose secret');
  });

  it('abort-fences in-flight resolutions synchronously before async cleanup and rejects stale results', async () => {
    const service = runtime();
    const result = deferred<string>();
    const cleanup = deferred<void>();
    let signal: AbortSignal | undefined;
    const first: ProfileSecretResolver = {
      resolveSecret: vi.fn(async (_reference, requestSignal) => {
        signal = requestSignal;
        return result.promise;
      }),
      dispose: vi.fn(async () => cleanup.promise),
    };
    const second = connection('second');
    const factory = vi.fn<ProfileProviderFactory>(async (_binding, context) =>
      context.profileName === 'a' ? first : second,
    );
    await service.attachProvider('unsendbox', factory);
    const oldSelection = service.readSelection();
    const operation = service.resolveSecret('PASSWORD', { origin: ORIGIN });
    const rejected = expect(operation).rejects.toThrow('invalidated');
    await spinUntil(() => signal !== undefined);
    const changed = service.select('b');
    expect(oldSelection.signal.aborted).toBe(true);
    expect(signal!.aborted).toBe(true);
    await spinUntil(() => vi.mocked(first.dispose).mock.calls.length === 1);
    expect(factory).toHaveBeenCalledTimes(1);
    result.resolve(SECRET);
    await rejected;
    cleanup.resolve();
    await changed;
    expect(factory).toHaveBeenCalledTimes(2);
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).resolves.toBe('second');
    await service.dispose();
    expect(second.dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes a late connection without reviving its retired generation', async () => {
    const service = runtime();
    const late = deferred<ProfileSecretResolver>();
    const retired = connection();
    const live = connection('live');
    const factory = vi.fn<ProfileProviderFactory>(async (_binding, context) =>
      context.profileName === 'a' ? late.promise : live,
    );
    const attachment = service.attachProvider('unsendbox', factory);
    await spinUntil(() => factory.mock.calls.length === 1);
    await service.select('b');
    late.resolve(retired);
    await attachment;
    expect(retired.dispose).toHaveBeenCalledTimes(1);
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).resolves.toBe('live');
    await service.dispose();
  });

  it('does not detach the replacement when a retired factory rejects on abort', async () => {
    const service = runtime();
    const slow = deferred<ProfileSecretResolver>();
    const live = connection('live');
    const factory = vi.fn<ProfileProviderFactory>(async (_binding, context) =>
      context.profileName === 'a' ? slow.promise : live,
    );
    const attached = service.attachProvider('unsendbox', factory);
    await spinUntil(() => factory.mock.calls.length === 1);
    await service.select('b');
    slow.reject(new Error(SECRET));
    await attached;
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).resolves.toBe('live');
    await service.dispose();
  });

  it('refuses self-resolution during provider initialization instead of deadlocking', async () => {
    const service = runtime();
    await service.attachProvider('unsendbox', async () => {
      await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).rejects.toThrow(
        'during provider initialization',
      );
      return connection();
    });
    await service.ready();
    await service.dispose();
  });

  it('combines request cancellation with the owning generation and discards a noncooperative result', async () => {
    const service = runtime();
    const controller = new AbortController();
    const result = deferred<string>();
    let signal: AbortSignal | undefined;
    await service.attachProvider('unsendbox', async () => ({
      resolveSecret: async (_reference, requestSignal) => {
        signal = requestSignal;
        return result.promise;
      },
      dispose: async () => {},
    }));
    const operation = service.resolveSecret('PASSWORD', { origin: ORIGIN, signal: controller.signal });
    const rejected = expect(operation).rejects.toThrow('invalidated');
    await spinUntil(() => signal !== undefined);
    controller.abort();
    expect(signal!.aborted).toBe(true);
    result.resolve(SECRET);
    await rejected;
    await service.dispose();
  });

  it('pins an immutable identity before initialization and refuses a changed source at resolution', async () => {
    const base = binding();
    const source = {
      ...base,
      secrets: { ...base.secrets, PASSWORD: { ...base.secrets.PASSWORD!, allowedOrigins: [ORIGIN] } },
    };
    const readBinding = vi.fn(() => source);
    const service = createProfileRuntime({ profileName: 'a', readBinding });
    source.mailboxId = 'changed';
    source.secrets.PASSWORD.credentialId = 'changed';
    source.secrets.PASSWORD.allowedOrigins.push('https://evil.test');
    const factory = vi.fn(async () => connection());
    await service.attachProvider('unsendbox', factory);
    expect(service.readSelection().integration?.mailboxId).toBe('mailbox-a');
    expect(Object.isFrozen(service.readSelection().integration?.secrets.PASSWORD)).toBe(true);
    expect(readBinding).toHaveBeenCalledTimes(1);
    await expect(service.resolveSecret('PASSWORD', { origin: 'https://evil.test' })).rejects.toThrow('invalidated');
    await service.dispose();
  });

  it('publishes declared profile env as a frozen copy and omits it when no reader is wired', async () => {
    const env = { LOGIN_EMAIL: 'ops@example.test' };
    const withEnv = createProfileRuntime({ profileName: 'a', readBinding: () => binding(), readEnv: () => env });
    env.LOGIN_EMAIL = 'changed@example.test';
    const withoutEnv = runtime();

    const selection = withEnv.readSelection();

    expect(selection.env).toEqual({ LOGIN_EMAIL: 'ops@example.test' });
    expect(Object.isFrozen(selection.env)).toBe(true);
    expect(withoutEnv.readSelection().env).toBeUndefined();
    await withEnv.dispose();
    await withoutEnv.dispose();
  });

  it('publishes a detached frozen settings snapshot fenced by generation', async () => {
    const objective = {
      id: 'inbox',
      measure: 'Inbox checks',
      target: 2,
      unit: 'sweeps',
      doneCondition: 'Classify requests',
      requiredEvidence: 'Report URL',
      window: { period: 'daily' as const, timeZone: 'Australia/Sydney' },
    };
    const routines = [
      {
        id: 'inbox',
        objective: 'Classify requests',
        checks: ['Report URL'],
        kpis: [{ id: 'x', action: 'Check inbox', target: 2, window: 'daily' as const, timezone: 'UTC' }],
      },
    ];
    const settings = {
      routines: structuredClone(routines),
      domains: ['dev'],
      roles: ['writer'],
      content: { gender: 'female', channels: ['blog', 'youtube'], videoVoice: 'aria' },
      wake: { periodMs: 900_000 },
      objectives: [structuredClone(objective)],
    };
    const service = createProfileRuntime({
      profileName: 'a',
      readBinding: () => undefined,
      readSettings: () => settings,
    });
    settings.domains.push('late');
    settings.roles.push('late-role');
    settings.content.channels.push('late-channel');
    settings.content.videoVoice = 'mutated';
    settings.wake.periodMs = 1;
    settings.objectives[0]!.window.timeZone = 'UTC';
    settings.objectives[0]!.target = 3;
    settings.routines[0]!.checks.push('late');
    settings.routines[0]!.kpis[0]!.target = 4;

    const selection = service.readSelection();

    expect(selection.settings).toEqual({
      domains: ['dev'],
      roles: ['writer'],
      content: { gender: 'female', channels: ['blog', 'youtube'], videoVoice: 'aria' },
      wake: { periodMs: 900_000 },
      objectives: [objective],
      routines,
    });
    expect(Object.isFrozen(selection.settings?.roles)).toBe(true);
    expect(Object.isFrozen(selection.settings?.content)).toBe(true);
    expect(Object.isFrozen(selection.settings?.content?.channels)).toBe(true);
    expect(Object.isFrozen(selection.settings?.routines?.[0]?.checks)).toBe(true);
    expect(Object.isFrozen(selection.settings?.routines?.[0]?.kpis?.[0])).toBe(true);
    expect(Object.isFrozen(selection.settings?.objectives)).toBe(true);
    expect(Object.isFrozen(selection.settings?.objectives?.[0])).toBe(true);
    expect(Object.isFrozen(selection.settings?.objectives?.[0]?.window)).toBe(true);
    expect(Object.isFrozen(selection.settings?.wake)).toBe(true);
    await service.select('a', { force: true });
    expect(service.readSelection().generation).toBe(2);
    expect(selection.signal.aborted).toBe(true);
    await service.dispose();
  });

  it('re-reads the same profile only when forced', async () => {
    const env = { LOGIN_EMAIL: 'ops@example.test' };
    const service = createProfileRuntime({ profileName: 'a', readBinding: () => undefined, readEnv: () => env });
    env.LOGIN_EMAIL = 'edited@example.test';

    await service.select('a');
    expect(service.readSelection()).toMatchObject({ env: { LOGIN_EMAIL: 'ops@example.test' }, generation: 1 });
    await service.select('a', { force: true });
    expect(service.readSelection()).toMatchObject({ env: { LOGIN_EMAIL: 'edited@example.test' }, generation: 2 });
    await service.dispose();
  });
  it('keeps same-process session providers and disposal independent', async () => {
    const a = runtime();
    const b = runtime();
    const first = connection('first-session');
    const second = connection('second-session');
    await a.attachProvider('unsendbox', async () => first);
    await b.attachProvider('unsendbox', async () => second);
    await a.dispose();
    await expect(a.resolveSecret('PASSWORD', { origin: ORIGIN })).rejects.toThrow('invalidated');
    await expect(b.resolveSecret('PASSWORD', { origin: ORIGIN })).resolves.toBe('second-session');
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).not.toHaveBeenCalled();
    await b.dispose();
  });

  it('sanitizes provider failures and rejects duplicate attachments', async () => {
    const service = runtime();
    const resolver = connection();
    resolver.resolveSecret.mockRejectedValue(new Error(SECRET));
    await service.attachProvider('unsendbox', async () => resolver);
    await expect(service.resolveSecret('PASSWORD', { origin: ORIGIN })).rejects.toThrow(
      'Profile secret resolution failed',
    );
    await expect(service.attachProvider('unsendbox', async () => connection())).rejects.toThrow('already attached');
    await service.dispose();
    const failed = runtime();
    await expect(
      failed.attachProvider('unsendbox', async () => {
        throw new Error(SECRET);
      }),
    ).rejects.toThrow('Profile provider initialization failed');
    await expect(failed.ready()).rejects.toThrow('Profile provider initialization failed');
    await failed.dispose();
  });

  it('preserves a safe provider failure reason through attach and ready without exposing the cause', async () => {
    const { service, warnings } = loggedRuntime();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const failure = Object.assign(new Error(SECRET), { reason: 'browser_launch_failed' });
    try {
      const expected = { message: 'Profile provider initialization failed', reason: 'browser_launch_failed' };
      await expect(
        service.attachProvider('unsendbox', async () => {
          throw failure;
        }),
      ).rejects.toMatchObject(expected);
      await expect(service.ready()).rejects.toMatchObject(expected);
      expect(JSON.stringify(warnings)).toContain('[po-profile] Provider initialization failed.');
      expect(JSON.stringify(warnings)).not.toContain(SECRET);
      expect(warnings).toHaveLength(1);
      expect(JSON.stringify(warnings)).toContain('browser_launch_failed');
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await service.dispose();
    }
  });

  it.each([undefined, '', 'ab', 'Browser_failed', 'browser-failed', `browser_${SECRET}`, 'a'.repeat(65), 42])(
    'uses a safe fallback for invalid provider reason %s',
    async (reason) => {
      const { service, warnings } = loggedRuntime();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        const failure = Object.assign(new Error(SECRET), { reason });
        const expected = {
          message: 'Profile provider initialization failed',
          reason: 'provider_initialization_failed',
        };
        await expect(
          service.attachProvider('unsendbox', async () => {
            throw failure;
          }),
        ).rejects.toMatchObject(expected);
        await expect(service.ready()).rejects.toMatchObject(expected);
        expect(JSON.stringify(warnings)).toContain('[po-profile] Provider initialization failed.');
        expect(JSON.stringify(warnings)).not.toContain(SECRET);
        expect(warnings).toHaveLength(1);
        expect(JSON.stringify(warnings)).toContain('provider_initialization_failed');
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        await service.dispose();
      }
    },
  );

  it('sanitizes a provider error whose reason accessor throws', async () => {
    const { service, warnings } = loggedRuntime();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const failure = Object.defineProperty(new Error(SECRET), 'reason', {
        get() {
          throw new Error(SECRET);
        },
      });
      await expect(
        service.attachProvider('unsendbox', async () => {
          throw failure;
        }),
      ).rejects.toMatchObject({
        message: 'Profile provider initialization failed',
        reason: 'provider_initialization_failed',
      });
      expect(JSON.stringify(warnings)).toContain('[po-profile] Provider initialization failed.');
      expect(JSON.stringify(warnings)).not.toContain(SECRET);
      expect(warnings).toHaveLength(1);
      expect(JSON.stringify(warnings)).toContain('provider_initialization_failed');
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await service.dispose();
    }
  });

  it('keeps the reason and logs once when a selected provider generation fails', async () => {
    const { service, warnings } = loggedRuntime();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await service.attachProvider('unsendbox', async (_binding, context) => {
        if (context.profileName === 'b')
          throw Object.assign(new Error(SECRET), { reason: 'browser_manager_unavailable' });
        return connection();
      });
      const expected = {
        message: 'Profile provider initialization failed',
        reason: 'browser_manager_unavailable',
      };
      await expect(service.select('b')).rejects.toMatchObject(expected);
      await expect(service.ready()).rejects.toMatchObject(expected);
      expect(JSON.stringify(warnings)).toContain('[po-profile] Provider initialization failed.');
      expect(JSON.stringify(warnings)).not.toContain(SECRET);
      expect(warnings).toHaveLength(1);
      expect(JSON.stringify(warnings)).toContain('browser_manager_unavailable');
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await service.dispose();
    }
  });

  it('retries a failed same-profile provider generation without replacing a healthy one', async () => {
    const service = runtime();
    let unavailable = true;
    const factory = vi.fn(async (selected: ProfileIntegrationBinding) => {
      if (selected.mailboxId === 'mailbox-b' && unavailable) throw new Error(SECRET);
      return connection();
    });
    try {
      await service.attachProvider('unsendbox', factory);
      await expect(service.select('b')).rejects.toThrow('Profile provider initialization failed');
      await expect(service.ready()).rejects.toThrow('Profile provider initialization failed');
      const failed = service.readSelection();
      unavailable = false;
      await service.select('b');
      await service.ready();
      expect(failed.signal.aborted).toBe(true);
      expect(service.readSelection().generation).toBe(failed.generation + 1);
      expect(factory).toHaveBeenCalledTimes(3);
      await service.select('b');
      expect(factory).toHaveBeenCalledTimes(3);
    } finally {
      await service.dispose();
    }
  });

  it('does not duplicate a same-profile initialization already in flight', async () => {
    const service = runtime();
    const pending = deferred<ProfileSecretResolver>();
    const factory = vi.fn(() => pending.promise);
    const attached = service.attachProvider('unsendbox', factory);
    await spinUntil(() => factory.mock.calls.length === 1);
    await service.select('a');
    expect(factory).toHaveBeenCalledTimes(1);
    pending.resolve(connection());
    await attached;
    await service.ready();
    await service.dispose();
  });

  it('resolves provider input aliases only for explicitly approved surface targets', async () => {
    const service = createProfileRuntime({
      profileName: 'a',
      readBinding: () => ({
        ...binding(),
        secrets: {
          ...binding().secrets,
          TOKEN: {
            credentialId: 'a',
            field: 'token',
            purposes: ['input'],
            allowedOrigins: [],
            allowedTargets: { ios: ['com.example.app'] },
          },
        },
      }),
    });
    const resolver = connection();
    await service.attachProvider('unsendbox', async () => resolver);
    await expect(service.resolveInputSecret('TOKEN', { surface: 'ios', target: 'com.example.app' })).resolves.toBe(
      SECRET,
    );
    for (const request of [
      { surface: 'computer', target: 'com.example.app' },
      { surface: 'ios', target: 'com.evil.app' },
      { surface: 'constructor', target: 'com.example.app' },
    ])
      await expect(service.resolveInputSecret('TOKEN', request)).rejects.toThrow('target is not allowed');
    await expect(service.resolveSecret('TOKEN', { origin: ORIGIN })).rejects.toThrow('alias is unavailable');
    expect(resolver.resolveSecret).toHaveBeenCalledTimes(1);
    await service.dispose();
  });

  it('resolves scoped vault aliases without a provider and does not store values or reread metadata', async () => {
    const secrets: Record<string, ProfileVaultSecretReference> = {
      TOKEN: {
        vault: { namespace: 'logins', key: 'fixture', field: 'password' },
        purposes: ['browser', 'input'],
        allowedOrigins: [ORIGIN],
        allowedTargets: { ios: ['com.example.app'] },
      },
    };
    const readSecrets = vi.fn(() => secrets);
    const readVault = vi.fn(async (_namespace: string, _key: string, _signal: AbortSignal) => ({ password: SECRET }));
    const service = createProfileRuntime({ profileName: 'a', readBinding: () => undefined, readSecrets, readVault });
    await expect(service.resolveSecret('TOKEN', { origin: ORIGIN })).resolves.toBe(SECRET);
    await expect(service.resolveInputSecret('TOKEN', { surface: 'ios', target: 'com.example.app' })).resolves.toBe(
      SECRET,
    );
    await expect(service.resolveSecret('TOKEN', { origin: 'https://evil.test' })).rejects.toThrow('origin');
    await expect(service.resolveInputSecret('TOKEN', { surface: 'ios', target: 'com.evil.app' })).rejects.toThrow(
      'target',
    );
    await expect(service.resolveSecret('constructor', { origin: ORIGIN })).rejects.toThrow('alias');
    expect(readVault).toHaveBeenCalledTimes(2);
    expect(readVault.mock.calls[0]?.slice(0, 2)).toEqual(['logins', 'fixture']);
    expect(readSecrets).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(service.readSelection())).not.toContain(SECRET);
    expect(Object.isFrozen(service.readSelection().secrets?.TOKEN?.vault)).toBe(true);
    await service.dispose();
  });

  it('falls back to a secret saved in the vault under its own allowlist, after profile aliases', async () => {
    const saved: Record<string, unknown> = {
      LOGIN: {
        value: SECRET,
        purposes: ['browser', 'input'],
        allowedOrigins: [ORIGIN],
        allowedTargets: { ios: ['com.example.app'] },
      },
      BAD: { value: SECRET, purposes: ['env'] },
    };
    const readVault = vi.fn(async (namespace: string, key: string) =>
      namespace === 'secrets' ? saved[key] : undefined,
    );
    const service = createProfileRuntime({ profileName: 'a', readBinding: () => undefined, readVault });
    await expect(service.resolveSecret('LOGIN', { origin: ORIGIN })).resolves.toBe(SECRET);
    await expect(service.resolveInputSecret('LOGIN', { surface: 'ios', target: 'com.example.app' })).resolves.toBe(
      SECRET,
    );
    await expect(service.resolveSecret('LOGIN', { origin: 'https://evil.test' })).rejects.toThrow('origin');
    await expect(service.resolveSecret('BAD', { origin: ORIGIN })).rejects.toThrow('alias is unavailable');
    await expect(service.resolveSecret('MISSING', { origin: ORIGIN })).rejects.toThrow('alias is unavailable');
    await expect(service.resolveSecret('login', { origin: ORIGIN })).rejects.toThrow('alias is unavailable');
    expect(readVault.mock.calls.map((call) => call[1])).toEqual(['LOGIN', 'LOGIN', 'LOGIN', 'BAD', 'MISSING']);
    await service.dispose();
  });
  it.each([undefined, null, 0, false, '', [], { password: SECRET }])(
    'rejects missing or nonstring vault values: %j',
    async (value) => {
      const service = createProfileRuntime({
        profileName: 'a',
        readBinding: () => undefined,
        readSecrets: () => ({
          TOKEN: { vault: { namespace: 'logins', key: 'fixture' }, purposes: ['browser'], allowedOrigins: [ORIGIN] },
        }),
        readVault: async () => value,
      });
      await expect(service.resolveSecret('TOKEN', { origin: ORIGIN })).rejects.toThrow(
        /Profile secret (resolution failed|field is unavailable)/,
      );
      await service.dispose();
    },
  );

  it('rejects inherited vault fields, sanitizes errors and refuses a missing vault', async () => {
    const readSecrets = () => ({
      TOKEN: {
        vault: { namespace: 'logins', key: 'fixture', field: 'password' },
        purposes: ['browser'] as const,
        allowedOrigins: [ORIGIN],
      },
    });
    for (const readVault of [
      undefined,
      async () => Object.create({ password: SECRET }),
      async () => {
        throw new Error(SECRET);
      },
    ]) {
      const service = createProfileRuntime({ profileName: 'a', readBinding: () => undefined, readSecrets, readVault });
      await expect(service.resolveSecret('TOKEN', { origin: ORIGIN })).rejects.toThrow(
        'Profile secret resolution failed',
      );
      await service.dispose();
    }
  });

  it.each(['switch', 'abort', 'dispose'] as const)('fences a late vault result after %s', async (action) => {
    const pending = deferred<string>();
    const controller = new AbortController();
    const readVault = vi.fn(() => pending.promise);
    const service = createProfileRuntime({
      profileName: 'a',
      readBinding: () => undefined,
      readSecrets: () => ({
        TOKEN: { vault: { namespace: 'logins', key: 'fixture' }, purposes: ['browser'], allowedOrigins: [ORIGIN] },
      }),
      readVault,
    });
    const result = service.resolveSecret('TOKEN', { origin: ORIGIN, signal: controller.signal });
    const rejected = expect(result).rejects.toThrow('invalidated');
    await spinUntil(() => readVault.mock.calls.length === 1);
    if (action === 'switch') await service.select('b');
    else if (action === 'abort') controller.abort();
    else await service.dispose();
    pending.resolve(SECRET);
    await rejected;
    await service.dispose();
  });

  it('rejects a newly published provider alias that collides with a selected vault alias', async () => {
    let current = binding();
    const readVault = vi.fn(async () => SECRET);
    const service = createProfileRuntime({
      profileName: 'a',
      readBinding: () => current,
      readSecrets: () => ({
        TOKEN: { vault: { namespace: 'logins', key: 'fixture' }, purposes: ['browser'], allowedOrigins: [ORIGIN] },
      }),
      readVault,
    });
    const resolver = connection();
    await service.attachProvider('unsendbox', async () => resolver);
    current = { ...current, secrets: { ...current.secrets, TOKEN: current.secrets.PASSWORD! } };
    await expect(service.resolveSecret('TOKEN', { origin: ORIGIN })).rejects.toThrow('aliases must be unique');
    expect(readVault).not.toHaveBeenCalled();
    expect(resolver.resolveSecret).not.toHaveBeenCalled();
    await service.dispose();
  });

  it('rejects ambiguous aliases shared by provider and vault', () => {
    expect(() =>
      createProfileRuntime({
        profileName: 'a',
        readBinding: () => binding(),
        readSecrets: () => ({
          PASSWORD: { vault: { namespace: 'logins', key: 'fixture' }, purposes: ['browser'], allowedOrigins: [ORIGIN] },
        }),
      }),
    ).toThrow('aliases must be unique');
  });

  it('publishes a session contract on the session scope and removes it with its binding', async () => {
    const scope = await PoServerScope.open('session');
    const service = runtime();
    const release = await scope.bind(PROFILE_RUNTIME_CONTRACT, service);
    expect(PROFILE_RUNTIME_CONTRACT.name).toBe(PROFILE_RUNTIME_SERVICE);
    expect(scope.resolve(PROFILE_RUNTIME_CONTRACT)).toBe(service);
    await release();
    expect(scope.resolve(PROFILE_RUNTIME_CONTRACT)).toBeUndefined();
    await service.dispose();
    await scope.dispose();
  });
});

describe('assertProfileReady expected execution identity', () => {
  const provider = {
    provider: 'unsendbox',
    organizationId: 'org-a',
    mailboxId: 'mailbox-a',
    credentialRef: 'local-auth',
  };
  const expectedProfile = (
    overrides: { profile?: string; provider?: Partial<typeof provider> } = {},
  ): PoWorkflowExpectedIdentity => ({
    kind: 'profile',
    scope: { workspaceId: 'workspace-a', product: 'product-a', revision: 'scope-1' },
    definitionRevision: 'definition-1',
    roles: ['writer'],
    // The stable ref is opaque: it deliberately differs from the provider credentialRef.
    ref: 'stable-ref',
    profile: overrides.profile ?? 'a',
    contentDigest: 'a'.repeat(64),
    policyDigest: 'b'.repeat(64),
    provider: { ...provider, ...overrides.provider },
  });
  const none: PoWorkflowExpectedIdentity = { kind: 'none' };

  /** Defaults to profile `a`; pass `{}` for a session that explicitly selected no profile. */
  async function admitted(selection: { profile?: string } = { profile: 'a' }) {
    const service = createProfileRuntime({
      ...(selection.profile === undefined ? {} : { profileName: selection.profile }),
      readBinding: (profile) => (profile === 'persona' ? undefined : binding(`mailbox-${profile}`)),
    });
    await service.attachProvider('unsendbox', async () => connection());
    return service;
  }

  /** A runtime whose snapshot and ready() the test scripts, to change state around the await. */
  function scripted(options: {
    snapshot?: () => Partial<ProfileRuntimeSnapshot>;
    ready?: (controller: AbortController, state: { generation: number }) => Promise<void>;
  }) {
    const controller = new AbortController();
    const state = { generation: 1 };
    return {
      runtime: {
        readSelection: () => ({
          profileName: 'a',
          integration: binding('mailbox-a'),
          generation: state.generation,
          signal: controller.signal,
          ...options.snapshot?.(),
        }),
        ready: () => options.ready?.(controller, state) ?? Promise.resolve(),
      } as unknown as ProfileRuntime,
      controller,
      state,
    };
  }

  it('admits a required named profile only after provider readiness', async () => {
    const service = await admitted();
    await expect(assertRequiredProfileReady(service, 'a', 'a', undefined, testInvocation)).resolves.toBeUndefined();
    await service.dispose();
  });

  it.each([
    [undefined, 'a'],
    ['a', undefined],
    ['other', 'a'],
  ])('rejects missing or mismatched required selection %s / %s', async (expected, selected) => {
    const { runtime } = scripted({});
    await expect(assertRequiredProfileReady(runtime, expected, selected)).rejects.toMatchObject({
      code: 'PO_STARTUP_NOT_READY',
      reason: 'selection',
      retryable: false,
    });
    await expect(assertRequiredProfileReady(undefined, 'a', 'a')).rejects.toMatchObject({ reason: 'selection' });
  });

  it('cancels required readiness without waiting for a blocked provider or reporting a retry failure', async () => {
    const { runtime } = scripted({ ready: () => new Promise<void>(() => {}) });
    const controller = new AbortController();
    const pending = assertRequiredProfileReady(runtime, 'a', 'a', controller.signal, testInvocation);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      assertRequiredProfileReady(runtime, 'a', 'a', controller.signal, testInvocation),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('emits a safe retryable failure for required provider initialization', async () => {
    const { runtime } = scripted({
      ready: async () => {
        throw new Error(SECRET);
      },
    });
    const failure = await assertRequiredProfileReady(runtime, 'a', 'a', undefined, testInvocation).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(failure).toMatchObject({ code: 'PO_STARTUP_NOT_READY', reason: 'provider', retryable: true });
    expect(String(failure)).not.toContain(SECRET);
    expect(JSON.stringify(failure)).not.toContain(SECRET);
  });

  it.each(['abort', 'generation', 'profile'] as const)(
    'fences required selection %s during initialization',
    async (change) => {
      const { runtime } = scripted({
        ready: async (controller, state) => {
          if (change === 'abort') controller.abort();
          else if (change === 'generation') state.generation++;
          else
            runtime.readSelection = () => ({
              profileName: 'other',
              generation: state.generation,
              signal: controller.signal,
            });
        },
      });
      await expect(assertRequiredProfileReady(runtime, 'a', 'a', undefined, testInvocation)).rejects.toMatchObject({
        reason: 'selection',
        retryable: false,
      });
    },
  );

  it('admits the exact selected profile and provider identity', async () => {
    const service = await admitted();
    await expect(assertProfileReady(service, expectedProfile())).resolves.toBeUndefined();
    await service.dispose();
  });

  it.each([
    ['name', { profile: 'other' }],
    ['provider', { provider: { provider: 'other-provider' } }],
    ['organization', { provider: { organizationId: 'org-b' } }],
    ['mailbox', { provider: { mailboxId: 'mailbox-b' } }],
    ['credential', { provider: { credentialRef: 'other-credential' } }],
    // Stable ref equal to the actual credentialRef must never stand in for a wrong credentialRef.
    ['credential despite matching stable ref', { provider: { credentialRef: 'stable-ref' } }],
  ])('rejects a mismatched %s without switching identity', async (_label, overrides) => {
    const service = await admitted();
    const before = service.readSelection();
    await expect(assertProfileReady(service, expectedProfile(overrides))).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
    expect(service.readSelection()).toBe(before);
    await service.dispose();
  });

  it('rejects an expected profile when no runtime or no profile is selected', async () => {
    await expect(assertProfileReady(undefined, expectedProfile())).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
    const roleless = await admitted({});
    await expect(assertProfileReady(roleless, expectedProfile())).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
    await roleless.dispose();
  });

  it('rejects an expected profile whose selection has no integration', async () => {
    const service = await admitted({ profile: 'persona' });
    await expect(assertProfileReady(service, expectedProfile({ profile: 'persona' }))).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
    await service.dispose();
  });

  it('admits an explicit roleless session only when no profile is actually selected', async () => {
    await expect(assertProfileReady(undefined, none)).resolves.toBeUndefined();
    const roleless = await admitted({});
    await expect(assertProfileReady(roleless, none)).resolves.toBeUndefined();
    await roleless.dispose();
  });

  it('rejects a roleless session that leaked a default or integration-less profile', async () => {
    const integrated = await admitted({ profile: 'a' });
    await expect(assertProfileReady(integrated, none)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    await integrated.dispose();
    const persona = await admitted({ profile: 'persona' });
    await expect(assertProfileReady(persona, none)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    await persona.dispose();
  });

  it('rejects when the provider is not initialized', async () => {
    const service = runtime();
    await expect(assertProfileReady(service, expectedProfile())).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    await service.dispose();
  });

  it('rejects when the selection generation changes while ready() is pending, even to the same identity', async () => {
    const { runtime: scriptedRuntime } = scripted({
      ready: async (_controller, state) => {
        state.generation += 1;
      },
    });
    await expect(assertProfileReady(scriptedRuntime, expectedProfile())).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
  });

  it('rejects when the selection is invalidated while ready() is pending', async () => {
    const { runtime: scriptedRuntime } = scripted({
      ready: async (controller) => {
        controller.abort();
      },
    });
    await expect(assertProfileReady(scriptedRuntime, expectedProfile())).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
  });

  it('rejects an already invalidated selection before awaiting ready()', async () => {
    const ready = vi.fn(async () => {});
    const { runtime: scriptedRuntime, controller } = scripted({ ready });
    controller.abort();
    await expect(assertProfileReady(scriptedRuntime, expectedProfile())).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
    expect(ready).not.toHaveBeenCalled();
  });

  it('rejects when the identity changes while ready() is pending', async () => {
    let mailboxId = 'mailbox-a';
    const { runtime: scriptedRuntime } = scripted({
      snapshot: () => ({ integration: binding(mailboxId) }),
      ready: async () => {
        mailboxId = 'mailbox-b';
      },
    });
    await expect(assertProfileReady(scriptedRuntime, expectedProfile())).rejects.toBeInstanceOf(
      PoHeadlessPromptAdmissionError,
    );
  });

  it('never carries secret values in an expected-identity failure', async () => {
    const { runtime: scriptedRuntime } = scripted({
      snapshot: () => ({ integration: { ...binding('mailbox-a'), credentialRef: SECRET } }),
      ready: async () => {
        throw new Error(SECRET);
      },
    });
    const failure = await assertProfileReady(scriptedRuntime, expectedProfile()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(JSON.stringify([(failure as Error).message, String((failure as Error).cause)])).not.toContain(SECRET);
  });

  it('keeps ordinary behavior when no expected identity is supplied', async () => {
    const readSelection = vi.fn();
    await expect(
      assertProfileReady({ readSelection, ready: async () => {} } as unknown as ProfileRuntime),
    ).resolves.toBeUndefined();
    expect(readSelection).not.toHaveBeenCalled();
    await expect(assertProfileReady(undefined)).resolves.toBeUndefined();
    const failing = { ready: async () => Promise.reject(new Error('not ready')) } as unknown as ProfileRuntime;
    await expect(assertProfileReady(failing)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    const service = await admitted({ profile: 'a' });
    await expect(assertProfileReady(service)).resolves.toBeUndefined();
    await service.dispose();
  });
});

describe('session root workflow profile admission', () => {
  /** Mounts the session root over a bare session scope, as the host does for a session. */
  async function mountRoot() {
    const context = new TestScope('session');
    const mounted = await mountSessionRoot({
      agent: {
        context: { environment: { HOME: '/home' }, repoRoot: '/repo', sessionId: 'session' },
        registerInitialSelectionResolver: () => () => undefined,
        subscribeSelection: () => () => undefined,
      },
      host: testHost('session', { workspaceId: 'workspace-a', homeDirectory: '/home' }),
      scope: context,
      fs: {} as never,
    });
    return { context, dispose: mounted.dispose };
  }

  it('provides the capability that checks the actual selection with assertProfileReady', async () => {
    const { context, dispose } = await mountRoot();
    const admission = context.service.resolve(PO_PROMPT_ADMISSION_CONTRACT);
    expect(context.get(PO_PROMPT_ADMISSION_SERVICE)).toBe(admission);
    expect(admission).toBeDefined();
    // No profile is selected in this session: an explicit none is admitted, an expected profile is not.
    await expect(admission!.assertReady({ kind: 'none' })).resolves.toBeUndefined();
    // The host forwards evidence as-is, so anything but a workflow identity is refused here.
    await expect(admission!.assertReady({ kind: 'team' })).rejects.toThrow('not a workflow identity');
    await expect(
      admission!.assertReady({
        kind: 'profile',
        scope: { workspaceId: 'workspace-a', product: 'product-a', revision: 'scope-1' },
        definitionRevision: 'definition-1',
        roles: ['writer'],
        ref: 'stable-ref',
        profile: 'a',
        contentDigest: 'a'.repeat(64),
        policyDigest: 'b'.repeat(64),
        provider: {
          provider: 'unsendbox',
          organizationId: 'org-a',
          mailboxId: 'mailbox-a',
          credentialRef: 'local-auth',
        },
      }),
    ).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    await dispose();
    // The root's bindings leave with it.
    expect(context.get(PO_PROMPT_ADMISSION_SERVICE)).toBeUndefined();
  });
});

it('pins only requested host grants to an applied generation and revokes on refresh', async () => {
  const integration = { ...binding(), browserResources: ['search-console', 'unknown'] };
  const runtime = createProfileRuntime({ readBinding: () => integration });
  await runtime.attachProvider('unsendbox', async () => connection());
  for (const name of ['alice', 'bob']) {
    await runtime.select(name, { capture: { binding: integration, browserGrants: ['search-console', 'other'] } });
    expect(runtime.readBrowserResources?.()).toEqual({
      'search-console': { mode: 'extension', profileName: 'po-shared-search-console' },
    });
    expect(runtime.readSelection().integration?.browser).toMatchObject({
      profileName: 'mailbox-a',
      proxySecret: 'PROXY_URL',
    });
  }
  const previous = runtime.readSelection();
  await runtime.select('bob', { force: true, capture: { binding: integration } });
  expect(previous.signal.aborted).toBe(true);
  expect(runtime.readBrowserResources?.()).toEqual({});
  await runtime.dispose();
});

it('rejects late saved-secret lookups after invalidation with INVALIDATED', async () => {
  let releaseLookup!: () => void;
  const readVault = vi.fn(
    () =>
      new Promise<undefined>((resolve) => {
        releaseLookup = () => resolve(undefined);
      }),
  );
  const service = createProfileRuntime({ readBinding: () => undefined, readVault });
  await service.select('alice');
  const pending = service.resolveSecret('SAVED_TOKEN', { origin: ORIGIN });
  await vi.waitFor(() => expect(readVault).toHaveBeenCalledTimes(1));
  service.invalidate();
  releaseLookup();
  await expect(pending).rejects.toThrow('Profile operation was invalidated');
  await service.dispose();
});
