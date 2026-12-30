import { execFileSync } from 'node:child_process';
import { accessSync } from 'node:fs';
import { resolve } from 'node:path';

function test(cwd, ...files) {
  // Vitest treats file names as filters. A missing suite must not silently disappear.
  for (const file of files) accessSync(resolve(cwd, file));
  execFileSync(resolve(cwd, 'node_modules/.bin/vitest'), ['run', '--coverage.enabled=false', ...files], {
    cwd,
    stdio: 'inherit',
  });
}

switch (process.argv[2]) {
  case 'postgres':
    if (!process.env.PO_TEST_POSTGRES_URL?.trim()) {
      throw new Error('Blocked: set PO_TEST_POSTGRES_URL to an isolated PostgreSQL test database');
    }
    test('packages/hosts/po-db-postgres', 'tests/integration/poDb.test.ts', 'tests/unit/postgresAdapter.test.ts');
    test('packages/foundations/po-audit-trail', 'tests/integration/postgres.test.ts');
    test(
      'packages/foundations/po-registry',
      'tests/contentionPostgres.test.ts',
      'tests/queryPlans.test.ts',
      'tests/integration/registry.test.ts',
    );
    test('packages/foundations/po-network', 'tests/integration/networkContentionPg.test.ts');
    test('packages/cli/po-cli', 'tests/server/postgresSessions.test.ts');
    break;
  case 'upgrade':
    execFileSync(process.execPath, ['--test', 'scripts/db-upgrade.test.mjs'], { stdio: 'inherit' });
    test('packages/core/po-build', 'tests/generate.test.ts', 'tests/modelCodegen.test.ts');
    test(
      'packages/foundations/po-db',
      'tests/unit/migrationRunner.test.ts',
      'tests/unit/poDb.test.ts',
      'tests/unit/txConformance.test.ts',
      'tests/unit/queryPlan.test.ts',
      'tests/unit/namespaces.test.ts',
      'tests/unit/readiness.test.ts',
      'tests/integration/processes.test.ts',
    );
    test(
      'packages/hosts/po-db-postgres',
      'tests/integration/migrations.test.ts',
      'tests/integration/txConformance.test.ts',
    );
    test('packages/hosts/po-host-node', 'tests/nodePlatformSqlite.test.ts');
    test('layers/automation/po-calendar', 'tests/unit/services/calendarDatabase.test.ts');
    test('layers/automation/po-workflow', 'tests/integration/workflowStoreProcesses.test.ts');
    test('packages/cli/po-cli', 'tests/cli/dbCommand.test.ts', 'tests/cli/dbSources.test.ts');
    break;
  default:
    throw new Error('Expected postgres or upgrade');
}
