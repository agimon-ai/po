import { describe, expect, it } from 'vitest';

import { DatabaseConfigError } from '../src/dataTypes/configErrors';
import { configScopeOf, mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';
import { resolveDatabaseTarget } from '../src/services/databaseConfig';

describe('database config', () => {
  it('keeps SQLite when config.yaml says nothing', () => {
    const config = parsePoConfig('', 'g.yaml');
    expect(config.database).toBeUndefined();
    expect(resolveDatabaseTarget(config.database, 'host')).toEqual({ adapter: 'sqlite' });
  });

  it('reads shared defaults with host and sessions overrides', () => {
    const config = parsePoConfig(
      'database:\n  adapter: postgres\n  urlEnv: PO_DATABASE_URL\n  slowTxWarnMs: 250\n  host:\n    backupOnMigrate: true\n  sessions:\n    secretFile: /etc/po/db\n',
      'g.yaml',
    );
    expect(resolveDatabaseTarget(config.database, 'host')).toEqual({
      adapter: 'postgres',
      urlEnv: 'PO_DATABASE_URL',
      slowTxWarnMs: 250,
      backupOnMigrate: true,
    });
    expect(resolveDatabaseTarget(config.database, 'sessions')).toMatchObject({ secretFile: '/etc/po/db' });
  });

  it('refuses plaintext connection strings with a clear message', () => {
    for (const yaml of [
      'database:\n  url: postgres://u:p@h/db\n',
      'database:\n  host:\n    url: postgres://u:p@h/db\n',
      'database:\n  dsn: postgres://u:p@h/db\n',
    ]) {
      const error = (() => {
        try {
          return parsePoConfig(yaml, 'g.yaml');
        } catch (caught) {
          return caught;
        }
      })();
      expect(error).toBeInstanceOf(DatabaseConfigError);
      expect((error as Error).message).toMatch(/connection strings carry credentials.*urlEnv.*secretFile/u);
    }
  });

  it('refuses unknown keys, adapters and malformed values', () => {
    expect(() => parsePoConfig('database:\n  adapter: mysql\n', 'g.yaml')).toThrow(/invalid database block/u);
    expect(() => parsePoConfig('database:\n  pool: 3\n', 'g.yaml')).toThrow(/invalid database block/u);
    expect(() => parsePoConfig('database:\n  urlEnv: postgres://x\n', 'g.yaml')).toThrow(/invalid database block/u);
    expect(() => parsePoConfig('database:\n  slowTxWarnMs: -1\n', 'g.yaml')).toThrow(/invalid database block/u);
    expect(() => parsePoConfig('database: postgres\n', 'g.yaml')).toThrow(/database to be an object/u);
  });

  it('accepts model files by package, model and missing dialect, only in the host config', () => {
    const models = (entry: string, dialect = 'postgres') =>
      `database:\n  models:\n    notes-plugin:\n      notes:\n        ${dialect}:\n          entry: ${JSON.stringify(entry)}\n`;
    const valid = models('./database-models/notes.postgres.server.ts');
    const host = parsePoConfig(valid, 'g.yaml');
    expect(host.database?.models).toEqual({
      'notes-plugin': { notes: { postgres: { entry: './database-models/notes.postgres.server.ts' } } },
    });
    // The adapter never sees them.
    expect(resolveDatabaseTarget(host.database, 'host')).toEqual({ adapter: 'sqlite' });
    expect(() => mergePoConfigs(parsePoConfig('', 'g.yaml'), parsePoConfig(valid, 'r.yaml'))).toThrow(/host-only/u);
    for (const entry of [
      '/etc/notes.postgres.server.ts',
      '../notes.postgres.server.ts',
      './a/../../notes.postgres.server.ts',
      'https://example.com/notes.postgres.server.ts',
      'file:///etc/notes.postgres.server.ts',
      './notes.ts',
    ])
      expect(() => parsePoConfig(models(entry), 'g.yaml'), entry).toThrow(/invalid database block/u);
    for (const dialect of ['sqlite', 'mysql'])
      expect(() => parsePoConfig(models('./notes.postgres.server.ts', dialect), 'g.yaml')).toThrow(
        /invalid database block/u,
      );
    const duplicate = valid + '        postgres:\n          entry: ./other.postgres.server.ts\n';
    expect(() => parsePoConfig(duplicate, 'g.yaml')).toThrow();
  });

  it('is host-only', () => {
    const host = parsePoConfig('database:\n  adapter: postgres\n', 'g.yaml');
    expect(mergePoConfigs(host, parsePoConfig('', 'r.yaml')).database).toEqual({ adapter: 'postgres' });
    expect(() => mergePoConfigs(host, parsePoConfig('database:\n  adapter: sqlite\n', 'r.yaml'))).toThrow(/host-only/u);
    expect(configScopeOf(['database', 'adapter'])).toBe('host');
  });
});
