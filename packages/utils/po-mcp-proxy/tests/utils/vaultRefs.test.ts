import { describe, expect, it, vi } from 'vitest';

import {
  assertNoVaultRefs,
  hasVaultRef,
  resolveVaultRefRecord,
  resolveVaultRefs,
  VAULT_REF_ERROR_MESSAGE,
} from '../../src/utils/vaultRefs';

const target = { serverName: 'svc', field: 'header' as const, key: 'Authorization', transport: 'http' as const };

describe('vaultRefs', () => {
  it('replaces every reference and resolves a repeated name once', async () => {
    const resolveSecret = vi.fn(async ({ name }: { name: string }) => `v-${name}`);
    await expect(resolveVaultRefs('Bearer ${vault:a}:${vault:b.c}:${vault:a}', target, resolveSecret)).resolves.toBe(
      'Bearer v-a:v-b.c:v-a',
    );
    expect(resolveSecret).toHaveBeenCalledTimes(2);
    expect(resolveSecret).toHaveBeenCalledWith({ ...target, name: 'a' });
  });

  it('leaves literal values alone and never calls the resolver', async () => {
    const resolveSecret = vi.fn();
    await expect(resolveVaultRefs('Bearer literal', target, resolveSecret)).resolves.toBe('Bearer literal');
    expect(resolveSecret).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed', '${vault:bad name}', async () => 'x'],
    ['too long', `\${vault:${'a'.repeat(65)}}`, async () => 'x'],
    ['no resolver', '${vault:a}', undefined],
    ['a miss', '${vault:a}', async () => undefined],
    ['a throwing resolver', '${vault:a}', async () => Promise.reject(new Error('secret-canary'))],
  ])('fails generically on %s', async (_label, value, resolver) => {
    const error = await resolveVaultRefs(value, target, resolver).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(VAULT_REF_ERROR_MESSAGE);
    expect((error as Error).message).not.toContain('secret-canary');
  });

  it('copies a record and passes each key as the target key', async () => {
    const source = { A: '${vault:x}', B: 'plain' };
    const resolveSecret = vi.fn(async () => 'resolved');
    const out = await resolveVaultRefRecord(
      source,
      { serverName: 'svc', field: 'env', transport: 'stdio' },
      resolveSecret,
    );
    expect(out).toEqual({ A: 'resolved', B: 'plain' });
    expect(source.A).toBe('${vault:x}');
    expect(resolveSecret).toHaveBeenCalledWith(expect.objectContaining({ key: 'A', name: 'x', field: 'env' }));
  });

  it('rejects references in forbidden fields', () => {
    expect(hasVaultRef('${vault:x}')).toBe(true);
    expect(() => assertNoVaultRefs(['node', '${vault:x}'])).toThrow(VAULT_REF_ERROR_MESSAGE);
    expect(() => assertNoVaultRefs(['node', undefined, 'plain'])).not.toThrow();
  });
});
