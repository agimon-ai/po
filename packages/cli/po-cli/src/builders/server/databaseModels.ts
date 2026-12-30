import type { DatabaseModelsConfig } from '@agimon-ai/po-config/config';
import {
  type PoServerMigrationsManifest,
  type PoServerMigrationsManifestV2,
  sanitizePluginDbPrefix,
} from '@agimon-ai/po-contract/db';
import { Hex } from 'effect/encoding';

import { cliHost, path, pathToFileURL } from '../../bin/hostBootstrap';
import { HostDatabaseError } from '../../dataTypes/databaseAdapterErrors';

const files = cliHost.hostControlFiles;
const DIALECT = 'postgres';
const RECORD = 'override.json';
const APPROVED = 'approved';
const MODULES = ['models.mjs', 'migrations.mjs'] as const;

/** config.yaml `database.models`, with the only folders its files may come from and be stored in. */
export interface HostDatabaseModels {
  readonly models: DatabaseModelsConfig;
  /** The folder config.yaml is in. Model files must really be inside it. */
  readonly configDirectory: string;
  /** Host-owned. Holds compiled models, their history and which one the owner approved. */
  readonly storage: string;
}

interface OverrideRecord {
  readonly version: 1;
  readonly ownerPackage: string;
  readonly dialect: typeof DIALECT;
  readonly models: PoServerMigrationsManifestV2['models'];
  readonly checksums: readonly string[];
  readonly files: Readonly<Record<(typeof MODULES)[number], string>>;
}

export interface PreparedModels {
  readonly digest: string;
  /** Revisions the approved override does not have yet, for the owner to read. */
  readonly pending: readonly { readonly version: number; readonly statements: readonly string[] }[];
  readonly approved: boolean;
}

const fail = (owner: string, reason: string, cause?: unknown) =>
  new HostDatabaseError({
    message: `database.models for ${owner}: ${reason}`,
    ...(cause === undefined ? {} : { cause }),
  });
const textEncoder = new TextEncoder();
const sha256 = (value: string | Uint8Array): string => {
  const digest = cliHost.hostCrypto.sha256Sync?.(typeof value === 'string' ? textEncoder.encode(value) : value);
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Hex.encode(digest);
};
const digestOf = (record: OverrideRecord) => sha256(JSON.stringify(record));
const missing = (error: unknown) => (error as { code?: string }).code === 'ENOENT';
const inside = (root: string, file: string) => file.startsWith(root + path.sep);
const folderOf = ({ storage }: HostDatabaseModels, owner: string) =>
  path.join(storage, `${sanitizePluginDbPrefix(owner)}.${DIALECT}`);

/** Whether the owner configured any model for this package. */
export const hasModelBinding = (host: HostDatabaseModels | undefined, owner: string): host is HostDatabaseModels =>
  host !== undefined && Object.hasOwn(host.models, owner);

/** The binding, once it only fills a gap: never a first-party package, never a dialect the package already ships. */
function binding(host: HostDatabaseModels, owner: string, manifest: PoServerMigrationsManifest | undefined) {
  if (owner.startsWith('@agimon-ai/')) throw fail(owner, 'Po packages ship every dialect and cannot be overridden.');
  if (!manifest) throw fail(owner, 'this package declares no database models.');
  if (manifest.version !== 2) throw fail(owner, 'this package was built before split models. Update it first.');
  if (manifest.dialects[DIALECT])
    throw fail(
      owner,
      `the package now ships its own ${DIALECT} models. Compare its first migration with the tables your override created, then remove this entry from config.yaml.`,
    );
  const configured = host.models[owner]!;
  const declared = manifest.models.map(({ name }) => name);
  const unknown = Object.keys(configured).find((name) => !declared.includes(name));
  if (unknown !== undefined) throw fail(owner, `it has no model named ${JSON.stringify(unknown)}.`);
  const entries = declared.map((name) => {
    const entry = Object.hasOwn(configured, name) ? configured[name]![DIALECT]?.entry : undefined;
    if (entry === undefined) throw fail(owner, `model ${name} needs a ${DIALECT} entry.`);
    return { name, entry };
  });
  return { entries, models: manifest.models };
}

async function readRecord(directory: string, owner: string): Promise<OverrideRecord> {
  const record = JSON.parse(await files.readFile(path.join(directory, RECORD), 'utf8')) as OverrideRecord;
  if (digestOf(record) !== path.basename(directory) || record.version !== 1 || record.dialect !== DIALECT)
    throw fail(owner, 'the prepared files were changed. Run po db prepare again.');
  if (record.ownerPackage !== owner) throw fail(owner, `the prepared files belong to ${record.ownerPackage}.`);
  return record;
}

async function verifyFiles(directory: string, owner: string, record: OverrideRecord): Promise<void> {
  for (const name of MODULES) {
    const file = path.join(directory, name);
    if ((await files.realpath(file)) !== file || sha256(await files.readFile(file)) !== record.files[name])
      throw fail(owner, `${name} was changed after it was prepared. Run po db prepare again.`);
  }
}

async function approvedDirectory(host: HostDatabaseModels, owner: string): Promise<string | undefined> {
  let digest: string;
  let folder: string;
  try {
    folder = await files.realpath(folderOf(host, owner));
    digest = (await files.readFile(path.join(folder, APPROVED), 'utf8')).trim();
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  if (!/^[0-9a-f]{64}$/u.test(digest)) throw fail(owner, 'the stored approval is unreadable. Approve it again.');
  return path.join(folder, digest);
}

/** Resolves a configured file, and refuses one that leaves the config folder through a link. */
async function modelFile(host: HostDatabaseModels, owner: string, entry: string): Promise<string> {
  const root = await files.realpath(host.configDirectory);
  let file: string;
  try {
    file = await files.realpath(path.resolve(root, entry));
  } catch (cause) {
    throw fail(owner, `could not read ${entry}.`, cause);
  }
  if (!inside(root, file)) throw fail(owner, `${entry} leaves the folder config.yaml is in.`);
  return file;
}

/**
 * Compiles the configured models outside the server and stores the result for review. It extends the approved history,
 * so a change that would alter applied tables fails here. Nothing it writes is used until the owner approves its digest.
 */
export async function prepareDatabaseModels(
  host: HostDatabaseModels,
  owner: string,
  manifest: PoServerMigrationsManifest | undefined,
): Promise<PreparedModels> {
  const { entries, models } = binding(host, owner, manifest);
  const resolved = await Promise.all(
    entries.map(async ({ name, entry }) => ({ name, file: await modelFile(host, owner, entry) })),
  );
  const folder = folderOf(host, owner);
  await files.mkdir(folder, { recursive: true, mode: 0o700 });
  const current = await approvedDirectory(host, owner);
  const work = await files.mkdtemp(path.join(await files.realpath(folder), '.prepare-'));
  try {
    if (current) await files.cp(path.join(current, 'drizzle'), path.join(work, 'drizzle'), { recursive: true });
    const { compileModelOverride } = await loadCompiler(owner, resolved[0]!.file);
    const { contribution, contracts } = await compileModelOverride({
      ownerPackage: owner,
      dialect: DIALECT,
      entries: resolved,
      directory: work,
    }).catch((cause: unknown) => {
      // The compiler child reports on stderr. The rest of the message repeats its command line.
      const { stderr, message } = cause as { stderr?: string; message?: string };
      const reason = (stderr || message || '').split('\n').find((line) => /error/iu.test(line)) ?? 'unknown error';
      throw fail(owner, `the models could not be compiled. ${reason.trim()}`, cause);
    });
    for (const { name, contract } of models)
      if (contracts.find((built) => built.name === name)?.contract !== contract)
        throw fail(
          owner,
          `model ${name} does not match the package's tables. Every table, column, value type and null rule must be the same as in SQLite.`,
        );
    const steps = contribution.migrations[DIALECT]!;
    const hashes = await Promise.all(
      MODULES.map(async (name) => [name, sha256(await files.readFile(path.join(work, name)))]),
    );
    const record: OverrideRecord = {
      version: 1,
      ownerPackage: owner,
      dialect: DIALECT,
      models,
      checksums: steps.map(({ checksum }) => checksum),
      files: Object.fromEntries(hashes) as OverrideRecord['files'],
    };
    const digest = digestOf(record);
    const target = path.join(path.dirname(work), digest);
    await files.writeFile(path.join(work, RECORD), JSON.stringify(record));
    const exists = await files.stat(target).then(
      () => true,
      (error: unknown) => {
        if (missing(error)) return false;
        throw error;
      },
    );
    if (!exists) await files.rename(work, target);
    const known = current ? (await readRecord(current, owner)).checksums.length : 0;
    return {
      digest,
      pending: steps.slice(known).map(({ version, statements }) => ({ version, statements })),
      approved: current === target,
    };
  } finally {
    await files.rm(work, { recursive: true, force: true });
  }
}

/** Po ships no compiler. The owner installs it beside the model files, with the schema helpers they import. */
async function loadCompiler(owner: string, file: string): Promise<typeof import('@agimon-ai/po-build')> {
  try {
    return (await import(
      cliHost.moduleLoader.resolve('@agimon-ai/po-build', pathToFileURL(file))
    )) as typeof import('@agimon-ai/po-build');
  } catch (cause) {
    throw fail(
      owner,
      'install @agimon-ai/po-build, @agimon-ai/po-db-postgres and drizzle-orm beside the model files to prepare them.',
      cause,
    );
  }
}

/** Makes one prepared digest the one this host runs. The digest names the exact files and SQL the owner reviewed. */
export async function approveDatabaseModels(host: HostDatabaseModels, owner: string, digest: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/u.test(digest)) throw fail(owner, 'the digest must be the 64 characters po db prepare printed.');
  const folder = await files.realpath(folderOf(host, owner)).catch(() => {
    throw fail(owner, 'nothing is prepared. Run po db prepare first.');
  });
  const directory = path.join(folder, digest);
  const record = await readRecord(directory, owner).catch((error: unknown) => {
    throw missing(error) ? fail(owner, 'no prepared files have that digest.') : error;
  });
  await verifyFiles(directory, owner, record);
  const current = await approvedDirectory(host, owner);
  const applied = current ? (await readRecord(current, owner)).checksums : [];
  if (applied.some((checksum, index) => record.checksums[index] !== checksum))
    throw fail(owner, 'these files were prepared from an older history. Run po db prepare again.');
  const stage = path.join(folder, `.${APPROVED}-${digest.slice(0, 12)}`);
  await files.writeFile(stage, digest, { mode: 0o600 });
  await files.rename(stage, path.join(folder, APPROVED));
}

/**
 * What the server loads for an approved override. It never compiles: it re-checks the approved files, the owner and the
 * package's current tables, and any difference stops the package before its services start.
 */
export async function admitDatabaseModels(
  host: HostDatabaseModels,
  owner: string,
  manifest: PoServerMigrationsManifest | undefined,
) {
  const { models } = binding(host, owner, manifest);
  const directory = await approvedDirectory(host, owner);
  if (!directory)
    throw fail(owner, `nothing is approved. Run po db prepare ${owner}, read its SQL, then po db approve it.`);
  const record = await readRecord(directory, owner);
  if (JSON.stringify(record.models) !== JSON.stringify(models))
    throw fail(
      owner,
      "the package's tables changed since this override was approved. Update your models, then prepare and approve them again.",
    );
  const verify = async () => verifyFiles(directory, owner, record);
  await verify();
  const digest = path.basename(directory);
  const load = (name: (typeof MODULES)[number]) => async () => {
    await verify();
    return (await import(`${pathToFileURL(path.join(directory, name)).href}?override=${digest}`)) as {
      default?: unknown;
    };
  };
  return {
    digest,
    dialect: DIALECT,
    checksums: record.checksums,
    directory,
    sha256: record.files['migrations.mjs'],
    migrationUrl: pathToFileURL(path.join(directory, 'migrations.mjs')).href,
    verify,
    loadMigrations: load('migrations.mjs'),
    loadModels: load('models.mjs'),
  } as const;
}
