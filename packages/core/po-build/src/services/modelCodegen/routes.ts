import { MODEL_DIALECTS } from '../../constants/layout';
import type { ExtensionEntry } from '../../types/extensionGraph';

export type ModelDialect = (typeof MODEL_DIALECTS)[number];

/** Where one dialect's generated and built modules live. A host imports only the pair it runs. */
export const dialectEntry = (kind: 'models' | 'migrations', dialect: ModelDialect) => `generated/${kind}.${dialect}.ts`;
export const dialectDist = (kind: 'models' | 'migrations', dialect: ModelDialect) =>
  `./dist/extensions/${kind}.${dialect}.mjs`;

/** One logical model and the file each dialect declares it in. */
export interface ModelRoute {
  readonly name: string;
  readonly files: { readonly [D in ModelDialect]?: string };
}

export interface ModelRoutes {
  /** SQLite first. Every model of a package supports the same dialects. */
  readonly dialects: readonly ModelDialect[];
  readonly models: readonly ModelRoute[];
}

const isDialect = (value: string | undefined): value is ModelDialect =>
  (MODEL_DIALECTS as readonly (string | undefined)[]).includes(value);

/** Groups `<name>.<dialect>.server.ts` files. Order follows the logical name, never the listing. */
export function modelRoutes(entries: readonly ExtensionEntry[]): ModelRoutes {
  const models = new Map<string, { [D in ModelDialect]?: string }>();
  for (const { name, target, file } of entries) {
    if (!isDialect(target))
      throw new Error(
        `${file}: ${target === undefined ? 'names no database dialect' : `'${target}' is not a database dialect`}; use ${name}.sqlite.server.ts and ${name}.postgres.server.ts`,
      );
    const files = models.get(name) ?? {};
    if (files[target]) throw new Error(`${file}: duplicates ${files[target]}`);
    files[target] = file;
    models.set(name, files);
  }
  const sorted = [...models].map(([name, files]) => ({ name, files })).sort((a, b) => (a.name < b.name ? -1 : 1));
  const missing = sorted.find((model) => !model.files.sqlite);
  if (missing) throw new Error(`${missing.files.postgres}: missing its canonical ${missing.name}.sqlite.server.ts`);
  const partial = sorted.filter((model) => !model.files.postgres);
  if (partial.length && partial.length < sorted.length)
    throw new Error(
      `${partial[0]!.files.sqlite}: missing ${partial[0]!.name}.postgres.server.ts, which the package's other models have`,
    );
  return { dialects: partial.length ? ['sqlite'] : [...MODEL_DIALECTS], models: sorted };
}
