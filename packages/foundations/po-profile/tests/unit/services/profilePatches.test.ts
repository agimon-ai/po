import { parseProfileBinding, type ProfileBrowserBinding } from '@agimon-ai/po-config/profiles';
import { describe, expect, it, vi } from 'vitest';

import { validatePatch } from '../../../src/services/profilePatches';

const signal = new AbortController().signal;
const base = { profileName: 'user', signal, generation: 1 };
const browser: ProfileBrowserBinding = { profileName: 'browser', allowedOrigins: ['https://example.org'] };
const integrated = {
  ...base,
  integration: parseProfileBinding({
    provider: 'mail',
    organizationId: 'org',
    mailboxId: 'm',
    credentialRef: 'c',
    secrets: {},
  }),
};
const ref = { credentialId: 'cred', field: 'password', allowedOrigins: browser.allowedOrigins };
const patch = { browser, secrets: { PASS: ref } };
const connection = { authorizeEnrichedSecrets: vi.fn(async () => {}), resolveSecret: vi.fn(), dispose: vi.fn() };

describe('profile enrichment validation', () => {
  it('copies metadata without accessors and bounds depth, keys and encoded bytes', async () => {
    const nested = { value: 'stable' };
    const valid = await validatePatch({ extensions: { nested } }, base, undefined, undefined, signal);
    nested.value = 'changed';
    expect(valid.extensions?.nested).toEqual({ value: 'stable' });
    expect(Object.isFrozen(valid.extensions?.nested)).toBe(true);
    const getter = vi.fn();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const extensions of [
      cycle,
      { bad: () => 0 },
      { bad: Symbol() },
      JSON.parse('{"__proto__":{}}'),
      { constructor: {} },
      { prototype: true },
      { [Symbol()]: false },
      Object.create({ unsafe: true }),
      Object.defineProperty({}, 'read', { get: getter, enumerable: true }),
      { long: 'é'.repeat(4096) },
      Array.from({ length: 10 }).reduce<object>((acc) => ({ acc }), {}),
    ]) {
      await expect(validatePatch({ browser, extensions }, base, undefined, undefined, signal)).rejects.toThrow();
    }
    expect(getter).not.toHaveBeenCalled();
  });
  it('rejects mutation of authority, standalone proxies and cross-provider references', async () => {
    for (const key of [
      'profileName',
      'integration',
      'provider',
      'credentialRef',
      'organizationId',
      'mailboxId',
      'env',
      'settings',
      'signal',
      'playbookHash',
      'browserGrants',
      'credentialOrigins',
      'permissions',
    ]) {
      await expect(validatePatch({ [key]: 'bad', browser }, integrated, 'mail', connection, signal)).rejects.toThrow();
    }
    for (const raw of [
      patch,
      { browser: { ...browser, proxySecret: 'PASS' } },
      { browser: { ...browser, profileName: 'po-shared-private' } },
    ]) {
      await expect(validatePatch(raw, base, 'mail', connection, signal)).rejects.toThrow();
    }
    await expect(validatePatch(patch, integrated, 'other', connection, signal)).rejects.toThrow();
    await expect(validatePatch(patch, integrated, 'mail', undefined, signal)).rejects.toThrow();
    await expect(
      validatePatch(patch, integrated, 'mail', { ...connection, authorizeEnrichedSecrets: undefined }, signal),
    ).rejects.toThrow();
    await expect(
      validatePatch(
        patch,
        {
          ...integrated,
          secrets: {
            PASS: { vault: { namespace: 'test', key: 'password' }, allowedOrigins: [], purposes: ['browser'] },
          },
        },
        'mail',
        connection,
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      validatePatch(
        patch,
        { ...base, integration: parseProfileBinding({ ...integrated.integration, secrets: patch.secrets }) },
        'mail',
        connection,
        signal,
      ),
    ).rejects.toThrow();
  });
  it('rejects widened origins, input, env and unrelated proxy aliases before authorization', async () => {
    for (const fields of [
      { allowedOrigins: ['https://bad.example'] },
      { purposes: ['browser', 'env'] },
      { purposes: ['input'], allowedTargets: { desktop: ['app'] }, allowedOrigins: [] },
      { purposes: ['proxy'], allowedOrigins: [] },
    ]) {
      await expect(
        validatePatch({ browser, secrets: { PASS: { ...ref, ...fields } } }, integrated, 'mail', connection, signal),
      ).rejects.toThrow();
    }
    expect(connection.authorizeEnrichedSecrets).not.toHaveBeenCalled();
    const approved = await validatePatch(patch, integrated, 'mail', connection, signal);
    expect(connection.authorizeEnrichedSecrets).toHaveBeenCalledWith(approved.aliases, approved.browser, signal);
    expect(approved.integration?.secrets.PASS?.purposes).toEqual(['browser']);
  });
});
