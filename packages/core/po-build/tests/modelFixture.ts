import fs from 'node:fs';
import path from 'node:path';
export const route = 'src/extensions/(backend)/model';

/** Two related tables and a trigger, declared once per dialect in a schema file the routes re-export. */
export function setupModel(dir: string) {
  link(dir);
  fs.mkdirSync(path.join(dir, 'src/services/store'), { recursive: true });
  for (const [dialect, core, create] of [
    ['sqlite', 'sqlite-core', 'sqliteTable'],
    ['postgres', 'pg-core', 'pgTable'],
  ] as const) {
    const trigger =
      "['CREATE TRIGGER '+prefix+'_write AFTER INSERT ON '+prefix+'_items BEGIN SELECT 1; SELECT 2; END']";
    fs.writeFileSync(
      path.join(dir, `src/services/store/schema.${dialect}.ts`),
      [
        `import * as d from 'drizzle-orm/${core}';`,
        'const bind = (prefix) => {',
        `const items=d.${create}(prefix+'_items',{id:d.text().primaryKey()});`,
        `return {items,links:d.${create}(prefix+'_links',{item:d.text().references(()=>items.id)})};`,
        '};',
        `export const schema = {dialect:'${dialect}',tables:()=>({}),bind,extensions:(prefix)=>${dialect === 'sqlite' ? trigger : '[]'}};`,
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, route, `items.${dialect}.server.ts`),
      `import {schema} from '../../../services/store/schema.${dialect}';\nexport default schema;\n`,
    );
  }
}

function link(dir: string) {
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.symlinkSync(path.resolve('node_modules/drizzle-orm'), path.join(dir, 'node_modules/drizzle-orm'), 'junction');
  fs.mkdirSync(path.join(dir, route), { recursive: true });
}

/** The same tables, one file per dialect. `tables` overrides a dialect's table body to make them differ. */
export function setupSplitModel(
  dir: string,
  options: { postgres?: false; postgresId?: string; exceptions?: string; extra?: string } = {},
) {
  link(dir);
  const model = (dialect: 'sqlite' | 'postgres', body: string, rest = '') => {
    const core = dialect === 'sqlite' ? 'sqlite-core' : 'pg-core';
    fs.writeFileSync(
      path.join(dir, route, `items.${dialect}.server.ts`),
      [
        `import * as d from 'drizzle-orm/${core}';`,
        `const table = d.${dialect === 'sqlite' ? 'sqliteTable' : 'pgTable'};`,
        `const bind = (prefix) => ({ items: table(prefix + '_items', ${body}) });`,
        `export default { dialect: '${dialect}', tables: () => ({}), bind, ${rest} };`,
      ].join('\n'),
    );
  };
  model('sqlite', `{ id: d.text().primaryKey(), ${options.extra ?? ''} }`);
  if (options.postgres !== false)
    model(
      'postgres',
      `{ id: ${options.postgresId ?? 'd.text().primaryKey()'}, ${options.extra ?? ''} }`,
      options.exceptions,
    );
}
