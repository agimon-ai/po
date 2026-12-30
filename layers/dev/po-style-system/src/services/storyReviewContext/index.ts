import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { StoriesIndexService, type DesignSystemConfig, type StyleSystemHost } from '@agimon-ai/po-style-system-tooling';

import type { StyleSystemCatalogProject as Project, StyleSystemCatalogView } from '../../types/styleSystemCatalog';
import type { DesignCheckFileSystem } from '../designCheck/type';
import type { StyleSystemPath } from '../stylePath';
import { isNativeStory } from '../styleSystemCatalog';
import type { StoryReviewContext, StoryReviewInput, StoryReviewResolution } from './type';

export type { StoryReviewContext, StoryReviewInput, StoryReviewResolution } from './type';

function relative(root: string, file: string, path: StyleSystemPath) {
  const value = path.relative(root, path.resolve(root, file));
  if (path.isAbsolute(value) || value === '..' || value.startsWith('..' + path.sep)) return undefined;
  return value.split(path.sep).join('/') || '.';
}
function config(project: Project) {
  return project.settings as Partial<DesignSystemConfig>;
}
function identity(project: Project) {
  const { brand, subsystem } = config(project);
  return { appPath: project.appPath, subsystemId: subsystem?.id ?? brand ?? project.appPath, brand };
}
function commonDepth(source: string, host: string) {
  const parts = source.split('/');
  const other = host.split('/');
  let depth = 0;
  while (depth < parts.length && parts[depth] === other[depth]) depth++;
  return depth;
}
function digest(value: unknown) {
  return sha256(
    JSON.stringify(value, (_, item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, item[key]]),
          )
        : item,
    ),
  );
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

/** Called only on the review path, with a refreshed catalog. Never execute workspace inputs. */
export async function resolveStoryReviewContext(
  workspaceRoot: string,
  fs: DesignCheckFileSystem,
  catalog: StyleSystemCatalogView,
  input: StoryReviewInput,
  path: StyleSystemPath,
  hostService?: StyleSystemHost,
): Promise<StoryReviewResolution> {
  const root = await fs.realpath(workspaceRoot);
  const canonical = async (file: string) => {
    const name = relative(root, path.resolve(workspaceRoot, file), path) ?? relative(workspaceRoot, file, path);
    if (!name) return undefined;
    const actual = await fs.realpath(path.resolve(root, name)).catch(() => undefined);
    return actual && relative(root, actual, path);
  };
  const storyPath = input.storyPath === undefined ? undefined : await canonical(input.storyPath);
  const appPath = input.appPath === undefined ? undefined : await canonical(input.appPath);
  const projects = [...catalog.projects].sort((a, b) => b.appPath.length - a.appPath.length);
  const owner = (file: string) => projects.find((p) => file.startsWith(p.appPath + '/') || p.appPath === '.');
  const name = input.componentName?.toLowerCase();
  const normalize = (value: string) => value.replace(/[^a-z0-9]/giu, '').toLowerCase();
  let stories = catalog.components.filter((c) =>
    input.storyPath !== undefined
      ? c.storyPath === storyPath
      : name && (c.title.toLowerCase() === name || c.title.split('/').at(-1)?.toLowerCase() === name),
  );
  if (input.storyPath === undefined && appPath && stories.some((c) => owner(c.storyPath)?.appPath === appPath))
    stories = stories.filter((c) => owner(c.storyPath)?.appPath === appPath);
  const matches = stories.flatMap((component) =>
    component.exports
      .filter((entry) => {
        if (input.storyExport !== undefined) return entry.exportName === input.storyExport;
        const requested = input.storyName ?? 'Playground';
        return [entry.exportName, entry.label].some((label) => label && normalize(label) === normalize(requested));
      })
      .map((entry) => ({ component, storyExport: entry.exportName, source: owner(component.storyPath) })),
  );
  if (matches.length !== 1 || catalog.truncated) {
    const status = matches.length || catalog.truncated ? 'ambiguous-story' : 'missing-story';
    return {
      status,
      warning: status + ': choose an exact storyPath and storyExport.',
      candidates: matches.map(({ component, storyExport, source }) => ({
        storyPath: component.storyPath,
        storyExport,
        subsystemId: source ? identity(source).subsystemId : component.storyPath,
      })),
    };
  }
  const { component, storyExport, source } = matches[0]!;
  const native =
    source?.bundler === 'vite-react-native' ||
    isNativeStory(component.storyPath) ||
    component.tags.some((tag) => ['native', 'react-native', 'native-rnw'].includes(tag.toLowerCase()));
  const compatible = (p: Project) => !p.error && (p.bundler === 'vite-react-native') === native;
  const hosts = projects.filter((p) => p.effectiveRole === 'host' && compatible(p));
  const failure = (
    status: 'unresolved-role' | 'incompatible-host' | 'ambiguous-subsystem' | 'missing-subsystem',
    choices = hosts,
  ): StoryReviewResolution => ({
    status,
    warning: status + ': select a compatible render host with appPath.',
    candidates: choices.map(identity),
  });
  if (!source || source.error) return failure('unresolved-role');
  let host: Project | undefined;
  if (input.appPath !== undefined) {
    host = projects.find((p) => p.appPath === appPath);
    if (!host || !compatible(host) || (host !== source && host.effectiveRole !== 'host'))
      return failure('incompatible-host');
  } else if (source.effectiveRole === 'host') {
    if (!compatible(source)) return failure('incompatible-host');
    host = source;
  } else if (source.effectiveRole === 'library') {
    const configured = config(source).nativeStoryHost;
    if (native && configured) {
      const selected = await canonical(configured);
      host = hosts.find((p) => p.appPath === selected);
      if (!host) return failure('incompatible-host');
    } else {
      const depth = Math.max(0, ...hosts.map((p) => commonDepth(source.appPath, p.appPath)));
      const closest = hosts.filter((p) => commonDepth(source.appPath, p.appPath) === depth);
      if (closest.length > 1) return failure('ambiguous-subsystem', closest);
      if (!closest.length) return failure('missing-subsystem');
      host = closest[0]!;
    }
  } else return failure('unresolved-role');
  if (source.effectiveRole === 'unresolved' && host !== source) return failure('unresolved-role');
  const settings = config(host);
  const { brand, subsystemId } = identity(host);
  const files = new EvidenceFiles(root, fs, catalog.packageManifests ?? [], path, hostService);
  const warnings = new Set<string>();
  const guidelines: StoryReviewContext['guidelines'][number][] = [];
  const rules = new Map<string, StoryReviewContext['rubric'][number]>();
  const directives = new Map<string, string>();
  let rubricMode: StoryReviewContext['rubricMode'] = 'extend';
  if (catalog.workspace) await files.read(catalog.workspace.configPath);
  for (const project of new Set([source, host])) {
    await files.read(project.configPath);
    const subsystem = config(project).subsystem;
    for (const file of subsystem?.principleDocuments ?? []) {
      const document = await files.read(file);
      if (guidelines.some((g) => g.path === document.path)) continue;
      guidelines.push(document);
      // Only flag explicit competing declarations. Prose is untrusted evidence, not executable policy.
      for (const [, key, value] of document.text.matchAll(/^\s*(?:[-*]\s+)?([\w.-]+)\s*:\s*([^\r\n]+)/gmu)) {
        const previous = directives.get(key!.toLowerCase());
        if (previous && previous !== value!.trim()) warnings.add('guideline-conflict');
        directives.set(key!.toLowerCase(), value!.trim());
      }
    }
    const review = subsystem?.review;
    for (const rule of review?.rubric ?? []) {
      const previous = rules.get(rule.id);
      if (previous && digest(previous) !== digest(rule)) warnings.add('guideline-conflict');
    }
    if (review?.rubricMode === 'replace') {
      rules.clear();
      rubricMode = 'replace';
    }
    for (const rule of review?.rubric ?? []) rules.set(rule.id, rule);
  }
  await files.walk(component.storyPath, false);
  const base = path.resolve(root, host.appPath);
  const themes = [
    settings.unistylesConfig,
    settings.themeProvider && (await files.provider(base, settings.themeProvider)),
    settings.rootComponent,
    ...(settings.cssFiles ?? []),
  ];
  for (const theme of themes) if (theme) await files.walk(path.resolve(base, theme), true);
  if (settings.themePath) await files.walk(settings.themePath, true);
  if (!files.verified || (!themes.some(Boolean) && !settings.themePath)) warnings.add('unverified-theme');
  const args = structuredClone(input.args ?? {});
  const context: Omit<StoryReviewContext, 'renderContextFingerprint'> = {
    checkoutRoot: root,
    sourceProjectPath: source.appPath,
    renderHostPath: host.appPath,
    storyPath: component.storyPath,
    storyExport,
    componentTitle: component.title,
    mockup: component.tags.includes('mockup'),
    subsystemId,
    subsystemLabel: settings.subsystem?.label ?? brand ?? subsystemId,
    brand,
    platform: native ? 'native-rnw' : 'web',
    presets: [...host.provenance.presets],
    colorScheme:
      settings.colorScheme === 'dark' || (settings.colorScheme !== 'light' && input.darkMode) ? 'dark' : 'light',
    viewport: {
      width: input.width ?? settings.viewport?.width ?? (native ? 393 : 1280),
      height: input.height ?? settings.viewport?.height ?? (native ? 852 : 800),
    },
    selector: input.selector,
    args,
    fixtureArgsDigest: digest(args),
    guidelines,
    rubric: structuredClone([...rules.values()]),
    rubricMode,
    warnings: [...warnings],
    themeVerification: warnings.has('unverified-theme') ? 'unverified' : 'verified',
    fileDigests: files.digests,
  };
  // Supplemental lint identity must not invalidate existing target approval fingerprints.
  const componentPath = await files.implementation(component.storyPath).catch(() => undefined);
  return { status: 'ready', context: freeze({ ...context, componentPath, renderContextFingerprint: digest(context) }) };
}

/** Resolve only workspace files. No require(), module execution or network fallbacks. */
class EvidenceFiles {
  readonly digests: Record<string, string> = Object.create(null);
  verified = true;
  private readonly visited = new Set<string>();
  private readonly packages = new Map<string, { manifest: string; exports?: unknown; main?: string } | null>();
  private indexed = false;
  private bytesLeft = 16 * 1024 * 1024;
  private edgesLeft = 512;
  constructor(
    private readonly root: string,
    private readonly fs: DesignCheckFileSystem,
    private readonly manifests: readonly string[],
    private readonly path: StyleSystemPath,
    private readonly host?: StyleSystemHost,
  ) {}

  private async load(file: string) {
    const location = this.path.resolve(this.root, file);
    if (!relative(this.root, location, this.path)) throw new Error('Evidence path escapes checkout.');
    const actual = await this.fs.realpath(location);
    const name = relative(this.root, actual, this.path);
    if (!name) throw new Error('Evidence path escapes checkout.');
    const stat = await this.fs.lstat(actual);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024 || (this.bytesLeft -= stat.size) < 0)
      throw new Error('Invalid or oversized review evidence.');
    const bytes = await this.fs.readFile(actual);
    if (bytes.length !== stat.size) throw new Error('Review evidence changed during read.');
    return { path: name, text: new TextDecoder().decode(bytes), hash: sha256(bytes) };
  }
  async read(file: string) {
    const result = await this.load(file);
    this.digests[result.path] = result.hash;
    return { path: result.path, text: result.text };
  }
  async provider(base: string, specifier: string) {
    if (specifier.startsWith('.') || this.path.isAbsolute(specifier)) return this.path.resolve(base, specifier);
    const target = await this.workspaceModule(specifier);
    if (!target) this.verified = false;
    return target;
  }
  private async workspaceModule(specifier: string) {
    if (!this.indexed) {
      this.indexed = true;
      for (const manifest of this.manifests) {
        try {
          const { text } = await this.load(manifest);
          const pkg = JSON.parse(text);
          if (typeof pkg?.name === 'string')
            this.packages.set(
              pkg.name,
              this.packages.has(pkg.name) ? null : { manifest, exports: pkg.exports, main: pkg.main },
            );
        } catch {
          /* Unreadable manifests cannot authorize a module. */
        }
      }
    }
    const parts = specifier.split('/');
    const name = parts.splice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    const pkg = this.packages.get(name);
    if (!pkg) return undefined;
    const key = parts.length ? './' + parts.join('/') : '.';
    const entries = pkg.exports;
    const table = entries && typeof entries === 'object' ? (entries as Record<string, unknown>) : undefined;
    let target = table?.[key] ?? (key === '.' ? entries : undefined);
    let wildcard: string | undefined;
    if (target === undefined && table) {
      for (const pattern of Object.keys(table).sort((a, b) => b.length - a.length)) {
        const [prefix, suffix] = pattern.split('*');
        if (suffix !== undefined && key.startsWith(prefix!) && key.endsWith(suffix)) {
          wildcard = key.slice(prefix!.length, key.length - suffix.length);
          target = table[pattern];
          break;
        }
      }
    }
    if (target && typeof target === 'object') {
      const options = target as Record<string, unknown>;
      target = options.style ?? options.import ?? options.default ?? options.require;
    }
    if (entries === undefined) target = parts.length ? parts.join('/') : pkg.main;
    if (typeof target !== 'string') return undefined;
    const directory = this.path.resolve(this.root, this.path.dirname(pkg.manifest));
    const resolved = this.path.resolve(
      directory,
      wildcard === undefined ? target : target.replaceAll('*', () => wildcard!),
    );
    if (!relative(directory, resolved, this.path)) return undefined;
    await this.read(pkg.manifest);
    return resolved;
  }
  async implementation(story: string) {
    const source = await this.load(story);
    if (source.hash !== this.digests[story]) return;
    const binding = StoriesIndexService.componentBinding(source.text, story, this.host);
    if (!binding || !/^\.{1,2}\//u.test(binding.source)) return;
    const location = this.path.resolve(this.root, this.path.dirname(story), binding.source);
    const file = await this.resolve(location, true);
    if (!file || !/\.[cm]?[jt]sx?$/u.test(file) || /\.(?:stories|d)\.[cm]?[jt]sx?$/u.test(file)) return;
    const component = await this.load(file);
    if (component.path === story || component.hash !== this.digests[component.path]) return;
    if (StoriesIndexService.declaresComponent(component.text, component.path, binding.name, this.host))
      return component.path;
    return;
  }
  private async resolve(location: string, unique = false) {
    const extensions = /\.[cm]?[jt]sx?$|\.css$|\.json$/iu.test(location)
      ? ['']
      : ['', '.ts', '.tsx', '.js', '.jsx', '.css', '/index.ts', '/index.tsx', '/index.js'];
    let found: string | undefined;
    for (const suffix of extensions) {
      const candidate = this.path.resolve(this.root, location + suffix);
      if (!relative(this.root, candidate, this.path)) return undefined;
      const actual = await this.fs.realpath(candidate).catch(() => undefined);
      if (actual && relative(this.root, actual, this.path) && (await this.fs.lstat(actual)).isFile()) {
        if (!unique) return actual;
        if (found) return undefined;
        found = actual;
      }
    }
    return found;
  }
  async walk(file: string, theme: boolean, depth = 0): Promise<void> {
    if (depth > 12 || this.visited.size >= 192 || --this.edgesLeft < 0) {
      this.verified = false;
      return;
    }
    try {
      const actual = await this.resolve(file);
      if (!actual) throw new Error('Unresolved review dependency.');
      const key = String(theme) + ':' + actual;
      if (this.visited.has(key)) return;
      this.visited.add(key);
      const { text } = await this.read(actual);
      const css = actual.endsWith('.css');
      const source = text.replace(/\/\*[\s\S]*?\*\//gu, '');
      const imports = css
        ? /@import\s*(?:url\(\s*)?["']?([^'"\s);]+)/giu
        : /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\(\s*)['"]([^'"]+)['"]/gu;
      if (theme && !css && /\b(?:require|import)\(\s*[^'"\s]/u.test(source)) this.verified = false;
      for (const match of source.matchAll(imports)) {
        if (this.edgesLeft <= 0) {
          this.verified = false;
          break;
        }
        this.edgesLeft--;
        const specifier = match[1]!;
        if (!css && ['react', 'react-native', 'react-native-unistyles', 'react/jsx-runtime'].includes(specifier))
          continue;
        const local = specifier.startsWith('.');
        let dependency = local
          ? this.path.resolve(this.path.dirname(actual), specifier)
          : await this.workspaceModule(specifier);
        if (!dependency && css && !specifier.includes('/') && specifier.endsWith('.css'))
          dependency = this.path.resolve(this.path.dirname(actual), specifier);
        if (dependency) await this.walk(dependency, theme || css || specifier.endsWith('.css'), depth + 1);
        else if (css || theme) this.verified = false;
      }
    } catch (error) {
      if (!theme && depth === 0) throw error;
      this.verified = false;
    }
  }
}

export interface StoryProvenanceDigests {
  readonly fileDigests: Readonly<Record<string, string>>;
  readonly verified: boolean;
}

/**
 * Collects content SHA-256 digests for a story, its resolved configs, theme stylesheets,
 * and transitive static workspace imports using the same EvidenceFiles walker as story review.
 * Never executes workspace inputs. Sets verified = false if any local dependency is unresolved
 * or unreadable, or if traversal limits are reached.
 */
export async function collectStoryProvenanceDigests(input: {
  readonly workspaceRoot: string;
  readonly fs: DesignCheckFileSystem;
  readonly path: StyleSystemPath;
  readonly catalog: StyleSystemCatalogView;
  readonly storyPath: string;
  readonly appPath: string;
}): Promise<StoryProvenanceDigests> {
  const { path } = input;
  const root = await input.fs.realpath(input.workspaceRoot);
  const files = new EvidenceFiles(root, input.fs, input.catalog.packageManifests ?? [], path);
  const project = input.catalog.projects.find((candidate) => candidate.appPath === input.appPath);
  const sourceProject = input.catalog.projects
    .filter((candidate) => input.storyPath.startsWith(candidate.appPath + '/') || candidate.appPath === '.')
    .sort((a, b) => b.appPath.length - a.appPath.length)[0];

  try {
    if (input.catalog.workspace) {
      await files.read(input.catalog.workspace.configPath);
    }
    for (const candidate of new Set([sourceProject, project])) {
      if (candidate?.configPath) {
        await files.read(candidate.configPath);
      }
    }
    await files.walk(input.storyPath, false);
    if (project) {
      const settings = config(project);
      const base = path.resolve(root, project.appPath);
      if (settings.tailwindConfig) {
        await files.walk(path.resolve(base, settings.tailwindConfig), false);
      }
      const themeEntries = [
        settings.unistylesConfig,
        settings.themeProvider && (await files.provider(base, settings.themeProvider)),
        settings.rootComponent,
        ...(settings.cssFiles ?? []),
      ];
      for (const theme of themeEntries) {
        if (theme) await files.walk(path.resolve(base, theme), true);
      }
      if (settings.themePath) {
        await files.walk(path.resolve(base, settings.themePath), true);
      }
    }
  } catch {
    files.verified = false;
  }

  const sorted: Record<string, string> = {};
  for (const key of Object.keys(files.digests).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = files.digests[key]!;
  }
  return { fileDigests: sorted, verified: files.verified };
}
