// sync: Node-only build hook. Runtime verification lives in po-core and does not import build tooling.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const isNativePlatformPackage = (name: string) =>
  /^@agimon-ai\/po-runner-(rmux|rtk)-(darwin|linux)-(arm64|x64)$/.test(name);
// The authored requirement is `workspace:<workspaceRange>` when present, else `published`. The prefix is never
// written: shipped files must not contain a workspace protocol string.
type PlatformRequirements = Record<string, { workspaceRange?: string; published: string }>;

const ARTIFACT = 'dist/po-runtime-identity.json';
const SKIPPED = ['.map', '.d.ts', '.d.mts', '.d.cts', '.tsbuildinfo'];
const SKIPPED_SOURCE_PATTERN = /\.(?:story|stories|fixtures?)\.[cm]?[jt]sx?$/u;

function inventory(root: string, targets: readonly string[]): string[] {
  const files = new Set<string>();
  const visit = (relative: string) => {
    if (relative === ARTIFACT || relative.split('/').includes('node_modules')) return;
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute)) return;
    if (fs.statSync(absolute).isDirectory()) {
      for (const name of fs.readdirSync(absolute)) visit(`${relative}/${name}`);
    } else if (!SKIPPED.some((suffix) => relative.endsWith(suffix))) files.add(relative);
  };
  for (const target of targets) {
    const relative = target.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (!relative || relative.startsWith('/') || /[*?!]/.test(relative) || relative.split('/').includes('..')) continue;
    visit(relative);
  }
  return [...files].sort();
}

function portableManifest(value: Record<string, unknown>): string {
  const normalized = { ...value };
  delete normalized.devDependencies;
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const entries = normalized[key];
    if (entries && typeof entries === 'object')
      normalized[key] = Object.fromEntries(
        Object.keys(entries)
          .sort()
          .map((name) => [
            name,
            isNativePlatformPackage(name) ? (entries as Record<string, unknown>)[name] : '<resolved>',
          ]),
      );
  }
  // Preserve nested condition-map order: exports/imports key order affects resolution.
  return JSON.stringify(
    Object.fromEntries(Object.entries(normalized).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
}

function digest(root: string, files: readonly string[], source = false): string {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file).update('\0');
    const bytes = fs.readFileSync(path.join(root, file));
    hash
      .update(source && file === 'package.json' ? portableManifest(JSON.parse(bytes.toString('utf8'))) : bytes)
      .update('\0');
  }
  return hash.digest('hex').slice(0, 32);
}

/**
 * Additive, versioned provenance inside the already-packaged dist directory.
 * Source covers both platform variants. Output is bound to shipped bytes, excluding
 * this artifact, maps/types, and package.json (publish rewrites workspace ranges).
 * Runtime graph identity separately covers actual manifest name/version/dependencies.
 */
export function writeContentProvenance(packageDirectory: string): void {
  const packageDir = path.resolve(packageDirectory);
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const platformRequirements: PlatformRequirements = {};
  const require = createRequire(path.join(packageDir, 'package.json'));
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const entries = manifest[key];
    if (!entries || typeof entries !== 'object') continue;
    for (const [name, requirement] of Object.entries(entries)) {
      if (!isNativePlatformPackage(name) || typeof requirement !== 'string') continue;
      if (!requirement.startsWith('workspace:')) {
        platformRequirements[name] = { published: requirement };
        continue;
      }
      let version: string | undefined;
      for (const directory of require.resolve.paths(name) ?? []) {
        const file = path.join(directory, name, 'package.json');
        if (fs.existsSync(file)) {
          version = JSON.parse(fs.readFileSync(file, 'utf8')).version;
          break;
        }
      }
      if (!version) {
        // No reliable publication projection: leave identity explicitly unavailable.
        fs.rmSync(path.join(packageDir, ARTIFACT), { force: true });
        return;
      }
      const workspaceRange = requirement.slice('workspace:'.length);
      const published =
        workspaceRange === '*'
          ? version
          : workspaceRange === '^' || workspaceRange === '~'
            ? `${workspaceRange}${version}`
            : workspaceRange;
      platformRequirements[name] = { workspaceRange, published };
    }
  }
  const shipped = Array.isArray(manifest.files)
    ? manifest.files.filter((file): file is string => typeof file === 'string')
    : [];
  const sourceFiles = inventory(packageDir, [
    'package.json',
    'src',
    'generated',
    'templates',
    'tsdown.config.ts',
    'runtimeEntries.json',
    ...shipped.filter((file) => !file.replace(/^\.\//, '').startsWith('dist')),
  ]).filter((file) => !SKIPPED_SOURCE_PATTERN.test(file));
  const outputFiles = inventory(packageDir, ['dist', ...shipped]).filter((file) => file !== 'package.json');
  if (sourceFiles.length === 0 || outputFiles.length === 0) return;
  fs.mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
  const target = path.join(packageDir, ARTIFACT);
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(
    temp,
    JSON.stringify({
      version: 1,
      platformRequirements,
      sourceFiles,
      sourceRevision: digest(packageDir, sourceFiles, true),
      manifestRevision: digest(packageDir, ['package.json'], true),
      outputFiles,
      outputRevision: digest(packageDir, outputFiles),
    }) + '\n',
  );
  fs.renameSync(temp, target);
}
