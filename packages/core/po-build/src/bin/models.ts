import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { register } from 'tsx/esm/api';

import type { Model } from '../services/modelCodegen/history';
import type { ModelRoutes } from '../services/modelCodegen/routes';

async function main() {
  const { name, routes } = JSON.parse(process.argv[2]!) as { name: string; routes: ModelRoutes };
  const prefix = sanitizePluginDbPrefix(name);
  const models: Model[] = [];
  register();
  const { compileHistory } = await import('../services/modelCodegen/history');
  // A host owner's folder may lack `"type": "module"`. Its files then load as CommonJS, one `default` deeper.
  const load = async (file: string) => {
    const { default: declared } = await import(pathToFileURL(path.resolve(file)).href);
    return declared?.dialect === undefined && declared?.default ? declared.default : declared;
  };
  for (const route of routes.models) {
    const model: Model = { name: route.name };
    for (const dialect of routes.dialects) {
      const file = route.files[dialect];
      if (!file) continue;
      const declared = await load(file);
      if (declared?.dialect !== dialect || typeof declared.bind !== 'function')
        throw new Error(
          `${file}: expected default ${dialect === 'sqlite' ? 'defineSqliteModel' : 'definePostgresModel'}(...)`,
        );
      model[dialect] = {
        tables: declared.bind(prefix),
        extensions: [...(declared.extensions?.(prefix) ?? [])],
        exceptions: ['sqliteOnlyTables', 'sqliteOnlyColumns', 'postgresOnlyColumns'].flatMap(
          (key) => declared[key] ?? [],
        ),
      };
    }
    models.push(model);
  }
  const output = await compileHistory(name, prefix, models, routes);
  process.stdout.write(JSON.stringify(output), () => process.exit(0));
}
main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
