import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';

import {
  FORBIDDEN_PACK_CONTENT,
  PACKAGE_MATRIX,
  PACKED_TOOLING_PACKAGES,
  type PackageMatrixEntry,
  packageRootFor,
  REPOSITORY_ROOT,
} from './packageMatrix';

const PACKAGE_DIRECTORY_NAME = 'package';
const PACK_FILE_SUFFIX = '.tgz';
const MAX_COMMAND_OUTPUT = 2 * 1024 * 1024;
// A first repository sync also stages the independent global generation.
const COMMAND_TIMEOUT_MS = 120_000;
// A clean test home starts with an empty pnpm store, so a closure install downloads from the public registry.
// A slow registry pushed those installs past two minutes in release runs.
const INSTALL_TIMEOUT_MS = 300_000;
const PNPM_COMMAND = 'pnpm';
const PACKAGE_JSON_FILE = 'package.json';
const NON_SOURCE_FILE_SUFFIXES = ['.map', '.d.mts', '.d.cts'] as const;
const UTF8_ENCODING = 'utf8';
const NEWLINE = '\n';
const PUBLIC_HOST_DEPENDENCIES: Readonly<Record<string, string>> = {
  '@earendil-works/pi-agent-core': '1.10.0',
  '@earendil-works/pi-ai': '1.10.0',
  '@earendil-works/pi-coding-agent': '1.10.0',
  // Supply both web component peers when automatic peer installation is disabled.
  react: '19.3.0',
  'react-dom': '19.3.0',
  ws: '8.23.2',
  zod: '4.6.7',
};
function isNonSourceFile(file: string): boolean {
  return NON_SOURCE_FILE_SUFFIXES.some((suffix) => file.endsWith(suffix));
}

export interface PackageManifest {
  readonly name?: string;
  readonly version?: string;
  readonly private?: boolean;
  readonly files?: readonly string[];
  readonly keywords?: readonly string[];
  readonly exports?: unknown;
  readonly pi?: { readonly extensions?: readonly string[] };
  readonly bin?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly [key: string]: unknown;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PackedPackage {
  readonly entry: PackageMatrixEntry;
  readonly sourceManifest: PackageManifest;
  readonly tarball: string;
  readonly unpackedRoot: string;
  readonly packedManifest: PackageManifest;
}

export interface ConsumerRoot {
  readonly root: string;
  readonly packageJsonPath: string;
}

function readJson(file: string): PackageManifest {
  return JSON.parse(fs.readFileSync(file, UTF8_ENCODING)) as PackageManifest;
}

function packageManifestPath(packageRoot: string): string {
  return path.join(packageRoot, PACKAGE_JSON_FILE);
}

export async function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
  timeoutMs = COMMAND_TIMEOUT_MS,
  timingLabel?: string,
): Promise<CommandResult> {
  const startedAt = performance.now();
  if (timingLabel) {
    process.stderr.write(
      `System-test phase: ${JSON.stringify({ phase: timingLabel, status: 'started', cwd })}${NEWLINE}`,
    );
  }
  return new Promise<CommandResult>((resolve) => {
    const child = execFileCallback(
      command,
      [...args],
      {
        cwd,
        env: environment,
        maxBuffer: MAX_COMMAND_OUTPUT,
        timeout: timeoutMs,
        killSignal: 'SIGTERM',
      },
      (error, stdout, stderr) => {
        const result = {
          code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
          stdout,
          stderr: error ? [stderr, error.message].filter(Boolean).join('\n') : stderr,
        };
        if (timingLabel) {
          process.stderr.write(
            `System-test phase: ${JSON.stringify({
              phase: timingLabel,
              status: 'completed',
              cwd,
              elapsedMs: Math.round(performance.now() - startedAt),
              code: result.code,
            })}${NEWLINE}`,
          );
        }
        resolve(result);
      },
    );
    child.stdin?.end();
  });
}

function rewriteWorkspaceDependencies(
  dependencies: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!dependencies) return undefined;
  return Object.fromEntries(
    Object.entries(dependencies).map(([name, version]) => [name, version.startsWith('workspace:') ? '0.0.0' : version]),
  );
}

function createPackStagingRoot(packageRoot: string, packDestination: string, sourceManifest: PackageManifest): string {
  const stagingRoot = path.join(packDestination, 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true });
  // Let pnpm resolve catalog: specs just as it does when packing in the repository.
  const workspaceFile = 'pnpm-workspace.yaml';
  fs.copyFileSync(path.join(REPOSITORY_ROOT, workspaceFile), path.join(stagingRoot, workspaceFile));
  for (const relative of sourceManifest.files ?? ['dist']) {
    const source = path.join(packageRoot, relative);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(stagingRoot, relative), { recursive: true });
  }
  for (const name of fs.readdirSync(packageRoot)) {
    if (!/^(README|LICENSE|CHANGELOG)(\.|$)/i.test(name)) continue;
    fs.cpSync(path.join(packageRoot, name), path.join(stagingRoot, name), { recursive: true });
  }

  const { devDependencies: _devDependencies, ...manifestWithoutDevDependencies } = sourceManifest;
  const stagedManifest: PackageManifest = {
    ...manifestWithoutDevDependencies,
    version: sourceManifest.version ?? '0.0.0',
    dependencies: rewriteWorkspaceDependencies(sourceManifest.dependencies),
    optionalDependencies: rewriteWorkspaceDependencies(sourceManifest.optionalDependencies),
    peerDependencies: rewriteWorkspaceDependencies(sourceManifest.peerDependencies),
  };
  fs.writeFileSync(packageManifestPath(stagingRoot), `${JSON.stringify(stagedManifest, null, 2)}${NEWLINE}`);
  return stagingRoot;
}

async function packPackageFromRoot(
  entry: PackageMatrixEntry,
  outputRoot: string,
  packageRoot: string,
): Promise<PackedPackage> {
  const sourceManifest = readJson(packageManifestPath(packageRoot));
  const packDestination = path.join(outputRoot, entry.name.replaceAll('/', '__').replace(/^@/, ''));
  fs.mkdirSync(packDestination, { recursive: true });
  const stagingRoot = createPackStagingRoot(packageRoot, packDestination, sourceManifest);

  const result = await runCommand(PNPM_COMMAND, ['pack', '--pack-destination', packDestination], stagingRoot);
  if (result.code !== 0) {
    const diagnostics = [result.stderr, result.stdout].filter(Boolean).join(NEWLINE);
    throw new Error(`pnpm pack failed for ${entry.name}: ${diagnostics}`);
  }

  const tarballs = fs.readdirSync(packDestination).filter((file) => file.endsWith(PACK_FILE_SUFFIX));
  if (tarballs.length !== 1) {
    throw new Error(`Expected one tarball for ${entry.name}, found ${tarballs.length}: ${result.stdout}`);
  }
  const tarball = path.join(packDestination, tarballs[0]);
  const unpackedRoot = path.join(packDestination, 'unpacked');
  fs.mkdirSync(unpackedRoot, { recursive: true });
  const unpackResult = await runCommand('tar', ['-xzf', tarball, '-C', unpackedRoot], outputRoot);
  if (unpackResult.code !== 0) {
    throw new Error(`tar extraction failed for ${entry.name}: ${unpackResult.stderr}`);
  }

  const packageDirectory = path.join(unpackedRoot, PACKAGE_DIRECTORY_NAME);
  if (!fs.existsSync(packageDirectory)) throw new Error(`Packed ${entry.name} has no package directory`);
  return {
    entry,
    sourceManifest,
    tarball,
    unpackedRoot: packageDirectory,
    packedManifest: readJson(packageManifestPath(packageDirectory)),
  };
}

export async function packPackage(entry: PackageMatrixEntry, outputRoot: string): Promise<PackedPackage> {
  return packPackageFromRoot(entry, outputRoot, packageRootFor(entry.name));
}

/** Packs a workspace package that sits outside the published matrix, such as a client that depends on Po. */
export async function packWorkspacePackage(
  name: string,
  relativeDirectory: string,
  outputRoot: string,
): Promise<PackedPackage> {
  const entry: PackageMatrixEntry = {
    name,
    relativeDirectory,
    layer: 'core',
    contributions: [],
    removedExports: [],
    resources: [],
  };
  return packPackageFromRoot(entry, outputRoot, path.resolve(REPOSITORY_ROOT, relativeDirectory));
}

export async function packPackageMatrix(outputRoot: string): Promise<ReadonlyMap<string, PackedPackage>> {
  const packed = new Map<string, PackedPackage>();
  for (const entry of PACKAGE_MATRIX) packed.set(entry.name, await packPackage(entry, outputRoot));
  for (const { name, relativeDirectory } of PACKED_TOOLING_PACKAGES) {
    packed.set(name, await packWorkspacePackage(name, relativeDirectory, outputRoot));
  }
  return packed;
}

export function createTemporaryRoot(prefix: string): string {
  // macOS's per-user tmp path is already long enough that pnpm's encoded store
  // names can cross NAME_MAX during the packed closure install.
  const base = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

export function createConsumerRoot(prefix = 'dp-consumer-'): ConsumerRoot {
  const root = createTemporaryRoot(prefix);
  const packageJsonPath = path.join(root, PACKAGE_JSON_FILE);
  fs.writeFileSync(
    packageJsonPath,
    `${JSON.stringify({ name: `system-${path.basename(root)}`, private: true, type: 'module', dependencies: {} }, null, 2)}${NEWLINE}`,
  );
  return { root, packageJsonPath };
}

export function writeConsumerDependencies(consumer: ConsumerRoot, dependencies: ReadonlyMap<string, string>): void {
  const manifest = readJson(consumer.packageJsonPath);
  const packageJson = {
    ...manifest,
    dependencies: {
      ...PUBLIC_HOST_DEPENDENCIES,
      ...manifest.dependencies,
      ...Object.fromEntries(
        // Match transitive tarball locators so pnpm installs one module identity.
        [...dependencies.entries()].map(([name, tarball]) => [name, `file:${tarball}`]),
      ),
    },
  };
  fs.writeFileSync(consumer.packageJsonPath, `${JSON.stringify(packageJson, null, 2)}${NEWLINE}`);
}

function linkPackedDependencies(
  dependencies: Record<string, string> | undefined,
  tarballs: ReadonlyMap<string, string>,
): Record<string, string> | undefined {
  if (!dependencies) return undefined;
  return Object.fromEntries(
    Object.entries(dependencies).map(([name, version]) => [
      name,
      tarballs.has(name) ? `file:${tarballs.get(name)}` : version,
    ]),
  );
}

export async function installLocalPackages(
  consumer: ConsumerRoot,
  packages: ReadonlyMap<string, PackedPackage>,
  timingLabel = 'installed package closure',
  environment?: NodeJS.ProcessEnv,
  installer: 'pnpm' | 'npm' = 'pnpm',
): Promise<CommandResult> {
  const preparationStartedAt = performance.now();
  process.stderr.write(
    `System-test phase: ${JSON.stringify({ phase: `${timingLabel}: prepare tarballs`, status: 'started', cwd: consumer.root })}${NEWLINE}`,
  );
  const tarballRoot = path.join(consumer.root, 'packed-tarballs');
  fs.mkdirSync(tarballRoot, { recursive: true });
  const tarballs = new Map(
    [...packages.keys()].map((name) => [
      name,
      path.join(tarballRoot, `${name.replaceAll('/', '__').replace(/^@/, '')}.tgz`),
    ]),
  );
  for (const [name, packed] of packages) {
    const stagingRoot = path.join(consumer.root, 'packed-staging', name.replaceAll('/', '__').replace(/^@/, ''));
    const packageRoot = path.join(stagingRoot, PACKAGE_DIRECTORY_NAME);
    fs.mkdirSync(stagingRoot, { recursive: true });
    fs.cpSync(packed.unpackedRoot, packageRoot, { recursive: true });
    const manifest: PackageManifest = {
      ...packed.packedManifest,
      dependencies: linkPackedDependencies(packed.packedManifest.dependencies, tarballs),
      optionalDependencies: linkPackedDependencies(packed.packedManifest.optionalDependencies, tarballs),
    };
    fs.writeFileSync(packageManifestPath(packageRoot), `${JSON.stringify(manifest, null, 2)}${NEWLINE}`);
    const tarball = tarballs.get(name);
    if (!tarball) throw new Error(`Missing tarball path for ${name}`);
    const packResult = await runCommand(
      'tar',
      ['-czf', tarball, '-C', stagingRoot, PACKAGE_DIRECTORY_NAME],
      consumer.root,
      { ...(environment ?? process.env), COPYFILE_DISABLE: '1' },
    );
    if (packResult.code !== 0) throw new Error(`Local tarball creation failed for ${name}: ${packResult.stderr}`);
  }
  writeConsumerDependencies(consumer, tarballs);
  process.stderr.write(
    `System-test phase: ${JSON.stringify({
      phase: `${timingLabel}: prepare tarballs`,
      status: 'completed',
      cwd: consumer.root,
      elapsedMs: Math.round(performance.now() - preparationStartedAt),
    })}${NEWLINE}`,
  );
  // Reuse pnpm's content-addressed cache; resolution and node_modules remain isolated in the consumer root.
  // Keep the lockfile inside the throwaway consumer root for deterministic installs.
  // An isolated test home must not turn an explicitly offline run into a public registry request.
  const offline = process.env.pnpm_config_offline === 'true' || process.env.npm_config_offline === 'true';
  const result = await runCommand(
    installer === 'pnpm' ? PNPM_COMMAND : 'npm',
    installer === 'pnpm'
      ? ['install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts', '--config.auto-install-peers=false']
      : ['install', '--prefer-offline', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund'],
    consumer.root,
    offline
      ? {
          ...(environment ?? process.env),
          npm_config_offline: 'true',
          pnpm_config_offline: 'true',
          pnpm_config_cache_dir: process.env.pnpm_config_cache_dir,
          pnpm_config_store_dir: process.env.pnpm_config_store_dir,
          npm_config_cache: process.env.npm_config_cache,
        }
      : environment,
    INSTALL_TIMEOUT_MS,
    `${timingLabel}: ${installer} install`,
  );
  // pnpm may create workspace metadata when it updates temporary install settings.
  fs.rmSync(path.join(consumer.root, 'pnpm-workspace.yaml'), { force: true });
  return result;
}

export interface CandidatePackageEntry {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly sha512: string;
}

export interface CandidateInstallOptions {
  readonly tarballDir: string;
  readonly publicPackageNames: readonly string[];
  readonly localPackages?: ReadonlyMap<string, PackedPackage>;
  readonly timingLabel?: string;
  readonly environment?: NodeJS.ProcessEnv;
}

function readPackageJsonFromTarball(tarballBytes: Buffer): Record<string, unknown> {
  const tar = gunzipSync(tarballBytes);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/u, '');
    const rawSize = header.subarray(124, 136).toString('utf8').replace(/\0.*$/u, '').trim();
    const size = Number.parseInt(rawSize || '0', 8);
    const dataStart = offset + 512;
    if (rawName === 'package/package.json' || rawName === './package/package.json') {
      return JSON.parse(tar.subarray(dataStart, dataStart + size).toString(UTF8_ENCODING)) as Record<string, unknown>;
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error('Candidate tarball is missing package/package.json');
}

function loadCandidateEntries(tarballDir: string): Map<string, CandidatePackageEntry> {
  const manifestPath = path.join(tarballDir, 'candidate-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing candidate-manifest.json in ${tarballDir}`);
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, UTF8_ENCODING)) as {
    packages?: readonly CandidatePackageEntry[] | Record<string, { version: string; filename: string; sha512: string }>;
  };
  const entries = new Map<string, CandidatePackageEntry>();
  if (Array.isArray(raw.packages)) {
    for (const entry of raw.packages) entries.set(entry.name, entry);
  } else if (raw.packages && typeof raw.packages === 'object') {
    for (const [name, entry] of Object.entries(raw.packages)) {
      entries.set(name, { name, ...entry });
    }
  }
  if (entries.size === 0) throw new Error(`No candidate packages declared in ${manifestPath}`);
  return entries;
}

function assertLockfileCandidateParity(
  lockfilePath: string,
  candidates: ReadonlyMap<string, CandidatePackageEntry>,
): void {
  if (!fs.existsSync(lockfilePath)) {
    throw new Error(`Expected pnpm-lock.yaml at ${lockfilePath}`);
  }
  const text = fs.readFileSync(lockfilePath, UTF8_ENCODING);
  const blockPattern =
    /^\s{2}'?(@agimon-ai\/[^@'\s]+)@([^':\s]+)'?:\s*\n(?:\s{4}.*\n)*?\s{4}resolution:\s*\{([^}]+)\}/gmu;
  let checked = 0;
  for (const match of text.matchAll(blockPattern)) {
    const [, name, version, resolution] = match;
    if (!name || !version || !resolution) continue;
    const expected = candidates.get(name);
    if (!expected) continue;
    if (version !== expected.version) {
      throw new Error(`Lockfile version drift for ${name}: expected ${expected.version}, got ${version}`);
    }
    const integrityMatch = resolution.match(/integrity:\s*([^\s,}]+)/u);
    if (!integrityMatch || integrityMatch[1] !== expected.sha512) {
      throw new Error(
        `Lockfile SHA-512 drift for ${name}@${version}: expected ${expected.sha512}, got ${integrityMatch?.[1] ?? 'missing'}`,
      );
    }
    checked += 1;
  }
  if (checked === 0) {
    throw new Error(`No candidate @agimon-ai/* packages verified in ${lockfilePath}`);
  }
}

/**
 * Installs unmodified retained candidate .tgz files from a local loopback npm registry,
 * keeping file: packing strictly for private local adapter fixtures.
 */
export async function installCandidatePackages(
  consumer: ConsumerRoot,
  options: CandidateInstallOptions,
): Promise<CommandResult> {
  const tarballDir = path.resolve(options.tarballDir);
  const timingLabel = options.timingLabel ?? 'candidate package closure';
  const candidates = loadCandidateEntries(tarballDir);
  const servedTarballs = new Map<
    string,
    { bytes: Buffer; manifest: Record<string, unknown>; entry: CandidatePackageEntry }
  >();

  for (const entry of candidates.values()) {
    const filePath = path.join(tarballDir, entry.filename);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing candidate tarball ${entry.filename} in ${tarballDir}`);
    }
    const bytes = fs.readFileSync(filePath);
    const actualSha512 = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (actualSha512 !== entry.sha512) {
      throw new Error(
        `Candidate tarball SHA-512 drift for ${entry.name}@${entry.version}: expected ${entry.sha512}, got ${actualSha512}`,
      );
    }
    servedTarballs.set(entry.name, { bytes, manifest: readPackageJsonFromTarball(bytes), entry });
  }

  let server: Server | undefined;
  try {
    server = createServer((req, res) => {
      const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (requestUrl.pathname.startsWith('/tarballs/')) {
        const filename = decodeURIComponent(requestUrl.pathname.slice('/tarballs/'.length));
        const match = [...servedTarballs.values()].find((item) => item.entry.filename === filename);
        if (!match) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(match.bytes);
        return;
      }
      const packageName = decodeURIComponent(requestUrl.pathname.replace(/^\/+/u, ''));
      const found = servedTarballs.get(packageName);
      if (!found) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      const address = server!.address() as AddressInfo;
      const base = `http://127.0.0.1:${address.port}`;
      const packument = {
        name: found.entry.name,
        'dist-tags': { latest: found.entry.version },
        versions: {
          [found.entry.version]: {
            ...found.manifest,
            name: found.entry.name,
            version: found.entry.version,
            dist: {
              tarball: `${base}/tarballs/${encodeURIComponent(found.entry.filename)}`,
              integrity: found.entry.sha512,
            },
          },
        },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(packument));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const registryUrl = `http://127.0.0.1:${port}/`;

    const existingManifest = JSON.parse(fs.readFileSync(consumer.packageJsonPath, UTF8_ENCODING)) as Record<
      string,
      unknown
    >;
    const dependencies: Record<string, string> = {};
    for (const name of options.publicPackageNames) {
      const candidate = candidates.get(name);
      if (!candidate) {
        throw new Error(`Requested public candidate package ${name} is missing from candidate-manifest.json`);
      }
      dependencies[name] = candidate.version;
    }

    if (options.localPackages && options.localPackages.size > 0) {
      const localTarballRoot = path.join(consumer.root, 'local-adapter-tarballs');
      fs.mkdirSync(localTarballRoot, { recursive: true });
      const localTarballs = new Map<string, string>();
      for (const [name] of options.localPackages) {
        if (candidates.has(name)) {
          throw new Error(`Public candidate package ${name} must not be installed as a local file: fixture`);
        }
        const tarballPath = path.join(localTarballRoot, `${name.replaceAll('/', '__').replace(/^@/, '')}.tgz`);
        localTarballs.set(name, tarballPath);
      }
      for (const [name, packed] of options.localPackages) {
        const stagingRoot = path.join(
          consumer.root,
          'local-adapter-staging',
          name.replaceAll('/', '__').replace(/^@/, ''),
        );
        const packageRoot = path.join(stagingRoot, PACKAGE_DIRECTORY_NAME);
        fs.mkdirSync(stagingRoot, { recursive: true });
        fs.cpSync(packed.unpackedRoot, packageRoot, { recursive: true });
        const rewrittenDeps = (deps?: Record<string, string>): Record<string, string> | undefined => {
          if (!deps) return undefined;
          return Object.fromEntries(
            Object.entries(deps).map(([dep, ver]) => {
              if (localTarballs.has(dep)) return [dep, `file:${localTarballs.get(dep)}`];
              if (candidates.has(dep)) return [dep, candidates.get(dep)!.version];
              return [dep, ver];
            }),
          );
        };
        const manifest: PackageManifest = {
          ...packed.packedManifest,
          dependencies: rewrittenDeps(packed.packedManifest.dependencies),
          optionalDependencies: rewrittenDeps(packed.packedManifest.optionalDependencies),
        };
        fs.writeFileSync(packageManifestPath(packageRoot), `${JSON.stringify(manifest, null, 2)}${NEWLINE}`);
        const tarballPath = localTarballs.get(name)!;
        const packResult = await runCommand(
          'tar',
          ['-czf', tarballPath, '-C', stagingRoot, PACKAGE_DIRECTORY_NAME],
          consumer.root,
          { ...(options.environment ?? process.env), COPYFILE_DISABLE: '1' },
        );
        if (packResult.code !== 0) {
          throw new Error(`Local adapter tarball creation failed for ${name}: ${packResult.stderr}`);
        }
        dependencies[name] = `file:${tarballPath}`;
      }
    }

    fs.writeFileSync(
      consumer.packageJsonPath,
      `${JSON.stringify({ ...existingManifest, dependencies }, null, 2)}${NEWLINE}`,
    );
    fs.writeFileSync(path.join(consumer.root, '.npmrc'), `@agimon-ai:registry=${registryUrl}${NEWLINE}`);

    const result = await runCommand(
      PNPM_COMMAND,
      ['install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts', '--config.auto-install-peers=false'],
      consumer.root,
      options.environment,
      INSTALL_TIMEOUT_MS,
      `${timingLabel}: candidate pnpm install`,
    );
    fs.rmSync(path.join(consumer.root, 'pnpm-workspace.yaml'), { force: true });
    if (result.code === 0) {
      assertLockfileCandidateParity(path.join(consumer.root, 'pnpm-lock.yaml'), candidates);
    }
    return result;
  } finally {
    if (server) {
      await new Promise<void>((resolveClose, rejectClose) =>
        server!.close((closeError) => (closeError ? rejectClose(closeError) : resolveClose())),
      );
    }
  }
}

export function installedPackageRoot(consumerRoot: string, name: string): string {
  return path.join(consumerRoot, 'node_modules', ...name.split('/'));
}

export function exportedFileTargets(manifest: PackageManifest): readonly string[] {
  const targets: string[] = [];
  function visit(value: unknown): void {
    if (typeof value === 'string') {
      if (value.startsWith('./')) targets.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const candidate of value) visit(candidate);
      return;
    }
    if (value && typeof value === 'object') {
      for (const candidate of Object.values(value)) visit(candidate);
    }
  }
  visit(manifest.exports);
  return [...new Set(targets)];
}

export function listPackageFiles(root: string): readonly string[] {
  const files: string[] = [];
  function visit(current: string, relative: string): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      const childRelative = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Packed output contains a symlink: ${childRelative}`);
      if (entry.isDirectory()) visit(child, childRelative);
      else files.push(childRelative);
    }
  }
  visit(root, '');
  return files.sort();
}

export function filesOutsideAllowlist(manifest: PackageManifest, files: readonly string[]): readonly string[] {
  const allowlist = manifest.files ?? [];
  return files.filter((file) => {
    if (file === PACKAGE_JSON_FILE || /^((README|LICENSE|CHANGELOG)(\.|$))/i.test(file)) return false;
    return !allowlist.some((allowed) => file === allowed || file.startsWith(`${allowed.replace(/\/$/, '')}/`));
  });
}

export function unsafePackedContent(packed: PackedPackage): readonly string[] {
  const issues: string[] = [];
  const files = listPackageFiles(packed.unpackedRoot);
  for (const file of files) {
    if (isNonSourceFile(file)) continue;
    const fullPath = path.join(packed.unpackedRoot, file);
    const raw = fs.readFileSync(fullPath, UTF8_ENCODING);
    // In JavaScript an unresolved dependency leaks as a dependency-map entry (`name: "workspace:*"`),
    // the shape an inlined manifest takes. A bare scope prefix or a protocol value held outside a map,
    // such as the installer's runtime workspace target, is not a leaked package specifier.
    let content = /\.[cm]?js$/u.test(file)
      ? raw
          .replace(/(["'])workspace:\1/gu, '')
          .replace(/(?<!:\s*)(["'])workspace:[^"'\r\n]*\1/gu, '')
          // A pnpm lockfile reader tests the protocol; it does not depend on a local package.
          .replace(/\.startsWith\((["'])link:\1\)/gu, '')
      : raw;
    // Only the unchanged release-age policy may mention the legacy scope.
    // Mask its complete declaration, never other occurrences in this file.
    if (
      packed.entry.name === '@agimon-ai/po-host-node' &&
      (file === 'dist/runtimePackages.cjs' ||
        file === 'dist/runtimePackages.mjs' ||
        file === 'dist/src/services/runtimePackages/index.cjs' ||
        file === 'dist/src/services/runtimePackages/index.mjs')
    ) {
      const policy =
        /^const RUNTIME_MIN_RELEASE_AGE_EXCLUDE = \[\s*"@agimon-ai\/\*",\s*"@agiflowai\/\*",\s*"@earendil-works\/\*",\s*"effect"\s*\];$/gmu;
      if (
        [...raw.matchAll(policy)].length === 1 &&
        [...raw.matchAll(/\b(?:const|let|var)\s+RUNTIME_MIN_RELEASE_AGE_EXCLUDE\b/gu)].length === 1 &&
        [...raw.matchAll(/@agiflowai\//gu)].length === 1
      ) {
        content = content.replace(policy, '');
      }
    }
    // These exact diagnostics and matcher literals reject retired forms; they are not runtime references.
    if (
      packed.entry.name === '@agimon-ai/vibe-lint-plugin-po-extension' &&
      /^dist\/rules\/architecture\.[cm]js$/u.test(file)
    ) {
      content = content
        .replace(
          /(["'`])po-capabilities(?: must not be declared or referenced| must not be referenced| package paths are forbidden)?\1/gu,
          '',
        )
        .replace(/`legacy extensions\/po (?:export|build entry|file): \$\{/gu, '`${');
    }
    // Scaffold templates are data rendered into the person's checkout, where workspace dependencies resolve.
    if (packed.entry.name === '@agimon-ai/po-scaffold' && file.startsWith('templates/')) continue;
    for (const token of FORBIDDEN_PACK_CONTENT) {
      if (content.includes(token)) issues.push(`${packed.entry.name}:${file}:${token}`);
    }
  }
  return issues;
}

export function writeMinimalPoRepository(root: string): void {
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(path.join(root, '.po', 'config.yaml'), 'projectTrust: always\n');
  fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), 'layers: {}\npreset: {}\n');
}

export function packageText(packed: PackedPackage): string {
  return listPackageFiles(packed.unpackedRoot)
    .filter((file) => !isNonSourceFile(file))
    .map((file) => fs.readFileSync(path.join(packed.unpackedRoot, file), UTF8_ENCODING))
    .join('\n');
}

export function packageManifestText(packed: PackedPackage): string {
  return JSON.stringify(packed.packedManifest);
}

export function sourcePackageManifest(name: string): PackageManifest {
  return readJson(path.join(packageRootFor(name), PACKAGE_JSON_FILE));
}

export function packageRootIsInRepository(name: string): boolean {
  return packageRootFor(name).startsWith(REPOSITORY_ROOT);
}
