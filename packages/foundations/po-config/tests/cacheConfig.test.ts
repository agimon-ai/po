import { describe, expect, it } from 'vitest';

import { configScopeOf, mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';

describe('cache.workspace config', () => {
  it('parses valid limits, boundary values, and omitted sections', () => {
    expect(parsePoConfig('projectTrust: ask\n', 'g.yaml').cache).toBeUndefined();
    expect(parsePoConfig('cache: {}\n', 'g.yaml').cache).toEqual({});
    expect(parsePoConfig('cache:\n  workspace: {}\n', 'g.yaml').cache).toEqual({ workspace: {} });
    expect(
      parsePoConfig(
        'cache:\n  workspace:\n    maxBytes: 268435456\n    maxObjectBytes: 8388608\n    idleTtlDays: 30\n',
        'g.yaml',
      ).cache,
    ).toEqual({
      workspace: {
        maxBytes: 268_435_456,
        maxObjectBytes: 8_388_608,
        idleTtlDays: 30,
      },
    });
    expect(
      parsePoConfig('cache:\n  workspace:\n    maxBytes: 0\n    maxObjectBytes: 1024\n    idleTtlDays: 1\n', 'g.yaml')
        .cache,
    ).toEqual({
      workspace: { maxBytes: 0, maxObjectBytes: 1024, idleTtlDays: 1 },
    });
    expect(parsePoConfig('cache:\n  workspace:\n    idleTtlDays: 365\n', 'g.yaml').cache).toEqual({
      workspace: { idleTtlDays: 365 },
    });
  });

  it('rejects non-objects, unknown keys, storage paths, and out-of-range values', () => {
    expect(() => parsePoConfig('cache: true\n', 'g.yaml')).toThrow(/cache/);
    expect(() => parsePoConfig('cache:\n  workspace: true\n', 'g.yaml')).toThrow(/cache\.workspace/);
    expect(() => parsePoConfig('cache:\n  global: {}\n', 'g.yaml')).toThrow(/cache/);
    expect(() => parsePoConfig('cache:\n  workspace:\n    path: /tmp/cache\n', 'g.yaml')).toThrow(/cache\.workspace/);
    expect(() => parsePoConfig('cache:\n  workspace:\n    directory: .cache\n', 'g.yaml')).toThrow(/cache\.workspace/);
    expect(() => parsePoConfig('cache:\n  workspace:\n    maxBytes: -1\n', 'g.yaml')).toThrow(
      /cache\.workspace\.maxBytes/,
    );
    expect(() => parsePoConfig('cache:\n  workspace:\n    maxBytes: 1.5\n', 'g.yaml')).toThrow(
      /cache\.workspace\.maxBytes/,
    );
    expect(() => parsePoConfig('cache:\n  workspace:\n    maxBytes: "1024"\n', 'g.yaml')).toThrow(
      /cache\.workspace\.maxBytes/,
    );
    expect(() => parsePoConfig('cache:\n  workspace:\n    maxObjectBytes: 1023\n', 'g.yaml')).toThrow(
      /cache\.workspace\.maxObjectBytes/,
    );
    expect(() =>
      parsePoConfig('cache:\n  workspace:\n    maxBytes: 2048\n    maxObjectBytes: 4096\n', 'g.yaml'),
    ).toThrow(/cache\.workspace\.maxObjectBytes.*cache\.workspace\.maxBytes/);
    expect(() => parsePoConfig('cache:\n  workspace:\n    idleTtlDays: 0\n', 'g.yaml')).toThrow(
      /cache\.workspace\.idleTtlDays/,
    );
    expect(() => parsePoConfig('cache:\n  workspace:\n    idleTtlDays: 366\n', 'g.yaml')).toThrow(
      /cache\.workspace\.idleTtlDays/,
    );
  });

  it('lets repository config tighten host ceilings or disable caching, never raise them', () => {
    const host = parsePoConfig(
      'cache:\n  workspace:\n    maxBytes: 10000\n    maxObjectBytes: 4096\n    idleTtlDays: 30\n',
      'g.yaml',
    );
    const tightened = parsePoConfig(
      'cache:\n  workspace:\n    maxBytes: 5000\n    maxObjectBytes: 2048\n    idleTtlDays: 7\n',
      'r.yaml',
    );
    expect(mergePoConfigs(host, tightened).cache).toEqual({
      workspace: { maxBytes: 5000, maxObjectBytes: 2048, idleTtlDays: 7 },
    });

    const raised = parsePoConfig(
      'cache:\n  workspace:\n    maxBytes: 999999\n    maxObjectBytes: 8192\n    idleTtlDays: 365\n',
      'r.yaml',
    );
    expect(mergePoConfigs(host, raised).cache).toEqual({
      workspace: { maxBytes: 10000, maxObjectBytes: 4096, idleTtlDays: 30 },
    });

    const disabledByRepo = parsePoConfig('cache:\n  workspace:\n    maxBytes: 0\n', 'r.yaml');
    expect(mergePoConfigs(host, disabledByRepo).cache).toEqual({
      workspace: { maxBytes: 0, maxObjectBytes: 4096, idleTtlDays: 30 },
    });

    const disabledByHost = parsePoConfig('cache:\n  workspace:\n    maxBytes: 0\n', 'g.yaml');
    expect(mergePoConfigs(disabledByHost, tightened).cache).toEqual({
      workspace: { maxBytes: 0, maxObjectBytes: 2048, idleTtlDays: 7 },
    });

    // Lowering maxBytes below the host's maxObjectBytes clamps maxObjectBytes to stay valid.
    const loweredMaxBytes = parsePoConfig('cache:\n  workspace:\n    maxBytes: 2048\n', 'r.yaml');
    expect(mergePoConfigs(host, loweredMaxBytes).cache).toEqual({
      workspace: { maxBytes: 2048, maxObjectBytes: 2048, idleTtlDays: 30 },
    });

    expect(mergePoConfigs(host, parsePoConfig('', 'r.yaml')).cache).toEqual(host.cache);
    expect(mergePoConfigs(parsePoConfig('', 'g.yaml'), tightened).cache).toEqual(tightened.cache);
    expect(mergePoConfigs(parsePoConfig('', 'g.yaml'), parsePoConfig('', 'r.yaml')).cache).toBeUndefined();
    expect(mergePoConfigs(parsePoConfig('cache: {}\n', 'g.yaml'), parsePoConfig('', 'r.yaml')).cache).toEqual({});
  });

  it('reports both scope for cache keys', () => {
    expect(configScopeOf(['cache'])).toBe('both');
    expect(configScopeOf(['cache', 'workspace', 'maxBytes'])).toBe('both');
  });
});
