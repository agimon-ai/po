import { describe, expect, it } from 'vitest';

import {
  assertNotMask,
  chainLayer,
  isVaultMask,
  layerSegment,
  layerSource,
  ownerDigest,
  VAULT_MASK,
  vaultChain,
} from '../../src/services/vaultChain';
import { vaultAddress, vaultSource } from '../../src/services/vaultRules';

const ENV = { id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301', key: 'staging' };
const USER = { issuer: 'https://id.example', subject: 'alice' };

describe('vaultChain', () => {
  it('orders all eight layers, profile first, env before Default', async () => {
    const layers = await vaultChain({ environment: ENV, profile: 'reviewer', user: USER, workspace: 'ws-1' });
    expect(layers.map((l) => [l.rank, l.owner, l.environment])).toEqual([
      [1, 'profile', 'current'],
      [2, 'profile', 'default'],
      [3, 'user', 'current'],
      [4, 'user', 'default'],
      [5, 'workspace', 'current'],
      [6, 'workspace', 'default'],
      [7, 'host', 'current'],
      [8, 'host', 'default'],
    ]);
    expect(layers[6]!.segment).toBe(ENV.id);
    expect(layers[7]!.segment).toBe('default');
    expect(layers[2]!.segment.endsWith('_staging')).toBe(true);
    expect(layers[0]!.segment.endsWith('_' + ENV.id)).toBe(true);
  });

  it('drops current layers on Default and owners without an id', async () => {
    const layers = await vaultChain({ environment: { id: 'default', key: 'default' }, workspace: 'ws-1' });
    expect(layers.map((l) => [l.rank, l.owner, l.environment])).toEqual([
      [6, 'workspace', 'default'],
      [8, 'host', 'default'],
    ]);
    expect(() => chainLayer(layers, { owner: 'profile', environment: 'default' })).toThrow();
  });

  it('keeps legacy host addresses byte for byte', () => {
    expect(vaultAddress(layerSegment('host', undefined, 'default'), 'secrets', 'A')).toEqual({
      namespace: 'secrets',
      key: 'A',
    });
    expect(vaultAddress(layerSegment('host', undefined, ENV.id), 'secrets', 'A').namespace).toBe(
      '@' + ENV.id + ':secrets',
    );
    expect(layerSource('secrets')).toEqual({ owner: 'host', environment: 'default', namespace: 'secrets' });
    expect(layerSource('@' + ENV.id + ':mcp.oauth')).toEqual({
      owner: 'host',
      environment: ENV.id,
      namespace: 'mcp.oauth',
    });
  });

  it('round-trips owner addresses within the existing segment rule', async () => {
    const digest = await ownerDigest('profile', 'reviewer');
    expect(digest).toMatch(/^[0-9a-f]{32}$/u);
    for (const env of ['default', ENV.id]) {
      const { namespace } = vaultAddress(layerSegment('profile', digest, env), 'pe.abc', 'k');
      expect(vaultSource(namespace).namespace).toBe('pe.abc');
      expect(layerSource(namespace)).toEqual({
        owner: 'profile',
        ownerDigest: digest,
        environment: env,
        namespace: 'pe.abc',
      });
    }
    const user = await ownerDigest('user', USER.issuer + '\0' + USER.subject);
    expect(layerSource('@u-' + user + '_staging:secrets').owner).toBe('user');
    expect(await ownerDigest('workspace', 'x')).not.toBe(await ownerDigest('profile', 'x'));
  });

  it('separates owners and rejects malformed segments', () => {
    expect(() => layerSegment('profile', undefined, 'default')).toThrow();
    expect(() => layerSegment('host', undefined, 'bad:env')).toThrow();
    expect(() => layerSource('@default:secrets')).toThrow();
  });

  it('only recognizes the exact mask value', () => {
    expect(isVaultMask(VAULT_MASK)).toBe(true);
    expect(isVaultMask({ $poVaultMask: 1, extra: 1 })).toBe(false);
    expect(isVaultMask('x')).toBe(false);
    expect(() => assertNotMask(VAULT_MASK)).toThrow();
    expect(() => assertNotMask({ $poVaultMask: 2 })).toThrow();
    expect(() => assertNotMask({ value: 'x' })).not.toThrow();
  });
});
