import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { desktopEntries } from '../scripts/entries.mjs';

/** Stage intact packages. Their own module URLs resolve resources and native bindings normally. */
export function stageRuntime(outDir: string, target: string): void {
  const root = import.meta.dirname;
  const modules = path.join(outDir, 'node_modules');
  const copied = new Map<string, string>();
  const require = createRequire(import.meta.url);
  const webRoot = path.dirname(require.resolve('@agimon-ai/po-web/package.json'));
  const runnerRoot = path.dirname(require.resolve('@agimon-ai/po-runner/package.json'));
  // The package's own workspace is relevant only to linked development dependencies.
  const workspaceRoot = path.resolve(root, '../../../..');
  for (const specifier of [...Object.values(desktopEntries), '@agimon-ai/po-web/bin/serve', '@agimon-ai/po-web']) {
    fs.accessSync(new URL(import.meta.resolve(specifier)));
  }
  for (const directory of ['web', 'pwa']) fs.accessSync(path.join(webRoot, 'dist', directory));
  copyRuntimePackages(workspaceRoot, modules, new Set(['@agimon-ai/po-cli']), root, new Set(), copied);
  copyRuntimePackages(
    workspaceRoot,
    modules,
    new Set(['@agimon-ai/po-runner-rmux-' + target, '@agimon-ai/po-runner-rtk-' + target]),
    runnerRoot,
    new Set(),
    copied,
  );
  const web = path.join(outDir, 'po-web');
  const manifest = require('@agimon-ai/po-web/package.json');
  copyPackagePayload(workspaceRoot, webRoot, web, manifest.files);
  copyRuntimePackages(
    workspaceRoot,
    path.join(web, 'node_modules'),
    new Set(Object.keys(manifest.dependencies)),
    webRoot,
    new Set(),
    copied,
  );
  for (const [file, specifier] of Object.entries(desktopEntries)) {
    const entry = path.join(outDir, file);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    const source = JSON.stringify(specifier);
    const defaultExport = specifier.endsWith('/extensions/server') ? 'export { default } from ' + source + ';' : '';
    fs.writeFileSync(entry, 'export * from ' + source + ';' + defaultExport + '\n');
  }
}

export function nativeDependency(name: string, target: string): boolean {
  return name.endsWith('-' + target) || (target.startsWith('linux-') && name.endsWith('-' + target + '-gnu'));
}

export function copyRuntimePackages(
  workspaceRoot: string,
  destinationRoot: string,
  packages: ReadonlySet<string>,
  resolutionRoot: string = workspaceRoot,
  shallowPackages: ReadonlySet<string> = new Set(),
  copied: Map<string, string> = new Map(),
): void {
  const rootRequire = createRequire(path.join(resolutionRoot, 'package.json'));
  // Reserve direct roots before any dependency can occupy their slots.
  for (const packageName of packages) {
    const destination = path.join(destinationRoot, ...packageName.split('/'));
    const source = fs.realpathSync(resolveManifest(rootRequire, packageName));
    if (copied.has(destination) && copied.get(destination) !== source)
      throw new Error(`Conflicting desktop runtime root: ${packageName}`);
    copied.set(destination, source);
  }
  const active = new Set<string>();
  const copy = (packageName: string, require: NodeJS.Require, owner = path.dirname(destinationRoot)): void => {
    const manifestPath = fs.realpathSync(resolveManifest(require, packageName));
    const lookup = createRequire(path.join(owner, 'package.json'));
    const visible = (lookup.resolve.paths(packageName) ?? [])
      .map((directory) => path.join(directory, ...packageName.split('/')))
      .find((candidate) => copied.has(candidate));
    const destination =
      visible === undefined
        ? path.join(destinationRoot, ...packageName.split('/'))
        : copied.get(visible) === manifestPath
          ? visible
          : path.join(owner, 'node_modules', ...packageName.split('/'));
    if (copied.get(destination) === manifestPath && fs.existsSync(path.join(destination, 'package.json'))) return;
    // NOTE: shadowed version cycles fail closed; supporting them needs verified relative package links.
    if (active.has(manifestPath)) throw new Error(`Shadowed cyclic desktop dependency: ${packageName}`);
    active.add(manifestPath);
    const source = path.dirname(manifestPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      files?: unknown;
    };
    copyPackagePayload(workspaceRoot, source, destination, manifest.files);
    copied.set(destination, manifestPath);
    if (shallowPackages.has(packageName)) {
      active.delete(manifestPath);
      return;
    }
    const dependencyRequire = createRequire(manifestPath);
    for (const dependency of Object.keys(manifest.dependencies ?? {})) copy(dependency, dependencyRequire, destination);
    for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
      if (nativeDependency(dependency, process.platform + '-' + process.arch))
        copy(dependency, dependencyRequire, destination);
    }
    for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
      // Native UI is a bundler input here; its native peers run only in the phone shell.
      if (packageName === '@agimon-ai/po-native-components') continue;
      // Optional integrations are not desktop requirements merely because the workspace installed them.
      if (manifest.peerDependenciesMeta?.[peer]?.optional) continue;
      copy(peer, dependencyRequire, destination);
    }
    active.delete(manifestPath);
  };

  for (const packageName of packages) copy(packageName, rootRequire);
}

function copyPackagePayload(workspaceRoot: string, source: string, destination: string, files: unknown): void {
  const workspacePackage = ['packages', 'layers'].some((directory) => {
    const relative = path.relative(path.join(workspaceRoot, directory), source);
    return relative !== '' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
  const publishedFiles = Array.isArray(files)
    ? files.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const copyOptions = {
    recursive: true,
    dereference: true,
    filter: (entry: string) =>
      path.basename(entry) !== 'node_modules' &&
      !/\.d\.[cm]?ts$/u.test(entry) &&
      !/\.(?:[cm]?js|[cm]?ts|css)\.map$/u.test(entry) &&
      // A package's demo site is not needed in the runtime.
      path.relative(source, entry) !== 'demo' &&
      // Expo's iOS build archives are not desktop runtime assets and cannot be notarized as macOS code.
      !(
        path.basename(entry) === 'xcframeworks' &&
        path.relative(source, entry).startsWith(`prebuilds${path.sep}output${path.sep}`)
      ),
  };
  if (!workspacePackage || publishedFiles.length === 0) {
    fs.cpSync(source, destination, copyOptions);
    return;
  }

  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(path.join(source, 'package.json'), path.join(destination, 'package.json'));
  for (const entry of publishedFiles) {
    const from = path.join(source, entry);
    if (!fs.existsSync(from) || entry === 'package.json') continue;
    fs.cpSync(from, path.join(destination, entry), copyOptions);
  }
}
function resolveManifest(require: NodeJS.Require, packageName: string): string {
  try {
    return require.resolve(`${packageName}/package.json`);
  } catch {
    for (const searchPath of require.resolve.paths(packageName) ?? []) {
      const candidate = path.join(searchPath, ...packageName.split('/'), 'package.json');
      if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`Could not locate package.json for ${packageName}.`);
  }
}
