import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { DbMigrationContribution } from '@agimon-ai/po-contract/db';

import type { ExtensionEntry } from '../../types/extensionGraph';
import { modelRoutes, type ModelRoutes } from './routes';

export interface GeneratedModels extends ModelRoutes {
  readonly contribution: DbMigrationContribution;
  readonly contracts: readonly { readonly name: string; readonly contract: string }[];
}

interface Compiled {
  readonly files: Readonly<Record<string, string>>;
  readonly contribution: DbMigrationContribution;
  readonly models: GeneratedModels['contracts'];
}

/** Loads the model files and replays `directory/drizzle` in an isolated child: only it loads Kit and awaits diffs. */
export function compileModels(directory: string, name: string, routes: ModelRoutes): Compiled {
  const local = createRequire(import.meta.url);
  const root = path.dirname(local.resolve('@agimon-ai/po-build/package.json'));
  const worker = path.join(root, import.meta.url.endsWith('.ts') ? 'src/bin/models.ts' : 'dist/bin/models.mjs');
  const result = execFileSync(process.execPath, [worker, JSON.stringify({ name, routes })], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 30000,
    killSignal: 'SIGKILL',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TSX_DISABLE_CACHE: '1' },
  });
  return JSON.parse(result) as Compiled;
}

export function generateModels(packageDir: string, models: readonly ExtensionEntry[], check = false): GeneratedModels {
  if (!models.length) throw new Error(packageDir + ': expected a host model');
  const routes = modelRoutes(models);
  const { name } = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { name: string };
  const { files, contribution, models: contracts } = compileModels(packageDir, name, routes);
  writeHistory(packageDir, files, check);
  return { ...routes, contribution, contracts };
}

/** Adds new revisions beside the committed ones. Any changed or missing committed file is tampering. */
export function writeHistory(packageDir: string, files: Readonly<Record<string, string>>, check = false): void {
  const history = path.join(packageDir, 'drizzle');
  const existing = fs.existsSync(history)
    ? fs
        .globSync('**/*', { cwd: history, withFileTypes: true })
        .filter((file) => !file.isDirectory())
        .map((file) => path.relative(history, path.join(file.parentPath, file.name)).split(path.sep).join('/'))
    : [];
  if (existing.length && !existing.includes('migrations.lock.json')) throw new Error('Missing migration lock');
  for (const file of existing)
    if (
      file !== 'migrations.lock.json' &&
      (!Object.hasOwn(files, file) || fs.readFileSync(path.join(history, file), 'utf8') !== files[file])
    )
      throw new Error('Tampered migration history: ' + file);
  if (existing.length === Object.keys(files).length) return;
  if (check) throw new Error(packageDir + ': stale migration history');
  const stage = fs.mkdtempSync(path.join(packageDir, '.drizzle-'));
  const prior = stage + '-previous';
  try {
    for (const [file, contents] of Object.entries(files)) {
      const dest = path.join(stage, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, contents);
    }
    if (fs.existsSync(history)) fs.renameSync(history, prior);
    try {
      fs.renameSync(stage, history);
    } catch (error) {
      if (fs.existsSync(prior)) fs.renameSync(prior, history);
      throw error;
    }
    fs.rmSync(prior, { recursive: true, force: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
