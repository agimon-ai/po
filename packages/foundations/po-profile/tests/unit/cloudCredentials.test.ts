import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import { CLOUD_CREDENTIALS_CONTRACT, parseCloudCredentialReferences } from '../../src/services/cloudCredentials';
import { createProfileRuntime } from '../../src/services/profileRuntime';

const reference = {
  alias: 'TOKEN',
  owner: 'org' as const,
  namespace: 'release',
  key: 'registry',
  revision: 1,
  updatedAt: 123,
  version: 'a'.repeat(64),
  purpose: 'Publish approved releases',
  allowedOrigins: ['https://registry.example'],
};

describe('hosted credential metadata', () => {
  it('uses a late-bound and replacement authority, then fails closed after unbind without desktop fallback', async () => {
    const scope = await PoServerScope.open('host');
    const readVault = vi.fn(async () => ({ password: 'desktop-value-must-not-be-used' }));
    const runtime = createProfileRuntime({
      profileName: 'fixture',
      readBinding: () => undefined,
      readSecrets: () => ({
        TOKEN: {
          vault: { namespace: 'logins', key: 'fixture', field: 'password' },
          purposes: ['browser', 'input'],
          allowedOrigins: reference.allowedOrigins,
          allowedTargets: { native: ['fixture.app'] },
        },
      }),
      readVault,
      get cloudCredentials() {
        return scope.resolve(CLOUD_CREDENTIALS_CONTRACT);
      },
    });
    try {
      const selection = runtime.readSelection();
      expect(selection.credentialOrigins).toBeUndefined();
      const first = vi.fn(async () => 'first-fixture-value');
      const unbind = await scope.bind(CLOUD_CREDENTIALS_CONTRACT, {
        allowedOrigins: reference.allowedOrigins,
        resolve: first,
      });
      expect(runtime.readSelection()).toBe(selection);
      expect(selection.credentialOrigins).toEqual(reference.allowedOrigins);
      expect(Object.isFrozen(selection.credentialOrigins)).toBe(true);
      await expect(runtime.resolveSecret('TOKEN', { origin: reference.allowedOrigins[0]! })).resolves.toBe(
        'first-fixture-value',
      );
      await unbind();
      expect(selection.credentialOrigins).toBeUndefined();
      await expect(runtime.resolveSecret('TOKEN', { origin: reference.allowedOrigins[0]! })).rejects.toThrow(
        /^Profile secret resolution failed$/,
      );
      await expect(runtime.resolveInputSecret('TOKEN', { surface: 'native', target: 'fixture.app' })).rejects.toThrow(
        'not allowed',
      );
      await expect(runtime.resolveProxySecret()).rejects.toThrow('not configured');
      const replacement = vi.fn(async () => 'replacement-fixture-value');
      await scope.bind(CLOUD_CREDENTIALS_CONTRACT, {
        allowedOrigins: ['https://replacement.example'],
        resolve: replacement,
      });
      expect(selection.credentialOrigins).toEqual(['https://replacement.example']);
      await expect(runtime.resolveSecret('TOKEN', { origin: 'https://replacement.example' })).resolves.toBe(
        'replacement-fixture-value',
      );
      expect(first).toHaveBeenCalledOnce();
      expect(replacement).toHaveBeenCalledOnce();
      expect(readVault).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
      await scope.dispose();
    }
  });
  it('fences a value whose hosted authority was withdrawn while resolution was pending', async () => {
    const scope = await PoServerScope.open('host');
    let finish!: (value: string) => void;
    const runtime = createProfileRuntime({
      readBinding: () => undefined,
      get cloudCredentials() {
        return scope.resolve(CLOUD_CREDENTIALS_CONTRACT);
      },
    });
    try {
      const unbind = await scope.bind(CLOUD_CREDENTIALS_CONTRACT, {
        allowedOrigins: reference.allowedOrigins,
        resolve: () =>
          new Promise<string>((done) => {
            finish = done;
          }),
      });
      const pending = runtime.resolveSecret('TOKEN', { origin: reference.allowedOrigins[0]! });
      await unbind();
      finish('discarded-fixture-value');
      await expect(pending).rejects.toThrow(/^Profile secret resolution failed$/);
    } finally {
      await runtime.dispose();
      await scope.dispose();
    }
  });
  it('detaches allowed origins and refuses values, malformed or forged cross-scope references', () => {
    const parsed = parseCloudCredentialReferences([reference], 'member');
    expect(parsed).toEqual([reference]);
    expect(parsed[0]?.allowedOrigins).not.toBe(reference.allowedOrigins);
    for (const entry of [
      { ...reference, value: 'never-accept' },
      { ...reference, owner: 'member' },
      { ...reference, allowedOrigins: ['https://registry.example/path'] },
      { ...reference, version: '' },
      { ...reference, revision: 0 },
      { ...reference, purpose: '' },
      { ...reference, alias: '__proto__' },
    ])
      expect(() => parseCloudCredentialReferences([entry], 'org')).toThrow();
    expect(() => parseCloudCredentialReferences([reference, reference], 'org')).toThrow();
    expect(() => parseCloudCredentialReferences(null, 'org')).toThrow();
    expect(() =>
      parseCloudCredentialReferences(
        Array.from({ length: 33 }, () => reference),
        'org',
      ),
    ).toThrow();
  });
  it('uses only the hosted authority, preserves invocation evidence, sanitizes failures and fences in-flight delivery', async () => {
    const resolve = vi.fn(async () => 'test-value');
    const readVault = vi.fn(async () => 'must-not-read');
    const runtime = createProfileRuntime({
      readBinding: () => undefined,
      readVault,
      cloudCredentials: { allowedOrigins: reference.allowedOrigins, resolve },
    });
    const signal = new AbortController().signal;
    expect(runtime.readSelection().credentialOrigins).toEqual(reference.allowedOrigins);
    await expect(
      runtime.resolveSecret('TOKEN', { origin: reference.allowedOrigins[0]!, signal, operationSignal: signal }),
    ).resolves.toBe('test-value');
    expect(resolve).toHaveBeenCalledWith('TOKEN', {
      purpose: 'browser',
      origin: reference.allowedOrigins[0],
      signal,
      operationSignal: signal,
    });
    expect(readVault).not.toHaveBeenCalled();
    await expect(runtime.resolveInputSecret('TOKEN', { surface: 'native', target: 'app' })).rejects.toThrow(
      'not allowed',
    );
    await expect(runtime.resolveProxySecret()).rejects.toThrow('not configured');
    resolve.mockRejectedValueOnce(new Error('sensitive diagnostic test-value'));
    await expect(runtime.resolveSecret('TOKEN', { origin: reference.allowedOrigins[0]! })).rejects.toThrow(
      /^Profile secret resolution failed$/,
    );
    let finish!: (value: string) => void;
    resolve.mockImplementationOnce(
      () =>
        new Promise<string>((done) => {
          finish = done;
        }),
    );
    const pending = runtime.resolveSecret('TOKEN', { origin: reference.allowedOrigins[0]! });
    runtime.invalidate();
    finish('test-value');
    await expect(pending).rejects.toThrow('resolution failed');
    await runtime.dispose();
    await expect(runtime.resolveSecret('TOKEN', { origin: reference.allowedOrigins[0]! })).rejects.toThrow(
      'resolution failed',
    );
  });
});
