import fs from 'node:fs';
import path from 'node:path';

import { compileModels, type GeneratedModels, writeHistory } from '.';

export interface ModelOverrideOptions {
  /** The package whose namespace these tables join. Its prefix is derived here, never taken from the model. */
  readonly ownerPackage: string;
  readonly dialect: 'postgres';
  /** Absolute model files by logical name. */
  readonly entries: readonly { readonly name: string; readonly file: string }[];
  /** Holds the earlier `drizzle/` history, if any, and receives the new history and modules. */
  readonly directory: string;
}

/**
 * Compiles a host owner's models for a dialect a package does not ship, through the same generator, additive checks and
 * history as a package's own. The modules are self-contained, so a server later loads them without a compiler.
 */
export async function compileModelOverride({
  ownerPackage,
  dialect,
  entries,
  directory,
}: ModelOverrideOptions): Promise<Pick<GeneratedModels, 'contribution' | 'contracts'>> {
  const models = [...entries]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map(({ name, file }) => ({ name, files: { [dialect]: file } }));
  const {
    files,
    contribution,
    models: contracts,
  } = compileModels(directory, ownerPackage, {
    dialects: [dialect],
    models,
  });
  writeHistory(directory, files);
  const entry = path.join(directory, 'entry.mjs');
  fs.writeFileSync(
    entry,
    [
      ...models.map(({ files }, index) => `import model${index} from ${JSON.stringify(files[dialect])};`),
      `export default { ${models.map(({ name }, index) => `${JSON.stringify(name)}: model${index}`).join(', ')} };`,
    ].join('\n'),
  );
  const { build } = await import('tsdown');
  try {
    await build({
      cwd: directory,
      config: false,
      entry: { models: entry },
      outDir: directory,
      clean: false,
      dts: false,
      format: 'esm',
      platform: 'node',
      // Paths in comments would make the output, and so its digest, depend on where it was built.
      minify: true,
      sourcemap: false,
      logLevel: 'silent',
      deps: { alwaysBundle: [/.*/u] },
      outExtensions: () => ({ js: '.mjs' }),
    });
  } finally {
    fs.rmSync(entry, { force: true });
  }
  fs.writeFileSync(path.join(directory, 'migrations.mjs'), `export default ${JSON.stringify([contribution])};\n`);
  return { contribution, contracts };
}
