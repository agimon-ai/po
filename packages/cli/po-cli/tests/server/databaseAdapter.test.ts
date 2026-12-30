import { describe, expect, it, vi } from 'vitest';

import { selectHostDbAdapter } from '../../src/builders/server/databaseAdapter';
import { HostDatabaseError } from '../../src/dataTypes/databaseAdapterErrors';

const fakeAdapter = { abiVersion: 1, dialect: 'postgres' } as never;

function options(overrides: Partial<Parameters<typeof selectHostDbAdapter>[1]> = {}) {
  const createPostgresDbAdapter = vi.fn(() => fakeAdapter);
  return {
    createPostgresDbAdapter,
    value: {
      environment: { PO_DATABASE_URL: 'postgres://default', CUSTOM_URL: 'postgres://custom' },
      poDbDirectory: '/home/me/.po/db',
      readSecretFile: vi.fn(async () => ({ mode: 0o100600, text: 'postgres://secret\n' })),
      loadPostgres: vi.fn(async () => ({ createPostgresDbAdapter })),
      ...overrides,
    },
  };
}

describe('selectHostDbAdapter', () => {
  it('keeps the SQLite default without loading Postgres', async () => {
    for (const config of [undefined, {}, { adapter: 'sqlite' as const }]) {
      const { value } = options();
      expect(await selectHostDbAdapter(config, value)).toBeUndefined();
      expect(value.loadPostgres).not.toHaveBeenCalled();
    }
  });

  it('builds one Postgres adapter from the named environment variable or the default one', async () => {
    const custom = options();
    expect(await selectHostDbAdapter({ adapter: 'postgres', urlEnv: 'CUSTOM_URL' }, custom.value)).toBe(fakeAdapter);
    expect(custom.createPostgresDbAdapter).toHaveBeenCalledExactlyOnceWith({ connectionString: 'postgres://custom' });
    const fallback = options();
    await selectHostDbAdapter({ adapter: 'postgres' }, fallback.value);
    expect(fallback.createPostgresDbAdapter).toHaveBeenCalledWith({ connectionString: 'postgres://default' });
  });

  it('reads an owner-only secret file outside the Po database folder', async () => {
    const ok = options();
    await selectHostDbAdapter({ adapter: 'postgres', secretFile: '/etc/po/dsn' }, ok.value);
    expect(ok.createPostgresDbAdapter).toHaveBeenCalledWith({ connectionString: 'postgres://secret' });
    const open = options({ readSecretFile: async () => ({ mode: 0o100644, text: 'x' }) });
    await expect(selectHostDbAdapter({ adapter: 'postgres', secretFile: '/etc/po/dsn' }, open.value)).rejects.toThrow(
      /chmod 600/u,
    );
    const inside = options();
    await expect(
      selectHostDbAdapter({ adapter: 'postgres', secretFile: '/home/me/.po/db/dsn' }, inside.value),
    ).rejects.toThrow(/outside/u);
    await expect(
      selectHostDbAdapter({ adapter: 'postgres', secretFile: 'relative/dsn' }, inside.value),
    ).rejects.toThrow(/absolute/u);
  });

  it('fails with a tagged error when the DSN or the package is missing, or the targets differ', async () => {
    const missing = options({ environment: {} });
    await expect(selectHostDbAdapter({ adapter: 'postgres' }, missing.value)).rejects.toBeInstanceOf(HostDatabaseError);
    const malformed = options({ environment: { PO_DATABASE_URL: 'not-a-url' } });
    await expect(selectHostDbAdapter({ adapter: 'postgres' }, malformed.value)).rejects.toThrow(/database URL/u);
    expect(malformed.value.loadPostgres).not.toHaveBeenCalled();
    const notInstalled = options({
      loadPostgres: async () => {
        throw new Error('Cannot find package');
      },
    });
    await expect(selectHostDbAdapter({ adapter: 'postgres' }, notInstalled.value)).rejects.toThrow(/not installed/u);
    const split = options();
    await expect(
      selectHostDbAdapter({ adapter: 'postgres', sessions: { adapter: 'sqlite' } }, split.value),
    ).rejects.toThrow(/same database/u);
  });
});
