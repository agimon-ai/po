/**
 * StoriesIndexService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Caching with file content hashing
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import { requireStyleSystemHost, type StyleSystemHost } from '../host';
import { log } from '../../utils/log';
import { TemplatesManagerService } from '../../utils/TemplatesManagerService';
import { isContained } from '../../utils/fsHelpers';
import { sha256Hex } from '../../utils/portable';
import { csfTools } from '../../utils/csfTools';
import { glob } from 'glob';
import type { ComponentInfo, StoriesIndexServiceConfig, StoryMeta } from './types';

const STORY_GLOB = '**/*.stories.{ts,tsx}';
const STORY_GLOB_IGNORES = [
  '**/node_modules/**',
  '**/dist/**',
  '**/.next/**',
  '**/build/**',
  '**/coverage/**',
  '**/.nx/**',
];
const DEFAULT_INDEX_CONCURRENCY = 4;
const MAX_INDEX_CONCURRENCY = 16;

interface CachedStoryParse {
  fileHash: string;
  component: ComponentInfo | null;
}

/**
 * StoriesIndexService handles indexing and querying Storybook story files.
 *
 * Provides methods for scanning story files, extracting metadata using AST parsing,
 * and querying components by tags, title, or name.
 *
 * @example
 * ```typescript
 * const service = new StoriesIndexService();
 * await service.initialize();
 * const components = service.getAllComponents();
 * const button = service.findComponentByName('Button');
 * ```
 */
/**
 * Result of initialization with success/failure statistics.
 */
export interface InitializationResult {
  /** Total number of story files found */
  totalFiles: number;
  /** Number of successfully indexed files */
  successCount: number;
  /** Number of files that failed to index */
  failureCount: number;
  /** List of files that failed with their error messages */
  failures: Array<{ filePath: string; error: string }>;
}

export class StoriesIndexService {
  private static readonly storyParseCache = new Map<string, CachedStoryParse>();
  private static readonly storyParseInFlight = new Map<string, Promise<ComponentInfo | null>>();

  /** Static CSF only. Never infer a component from a title, filename or other imports. */
  static componentBinding(content: string, fileName: string, host?: StyleSystemHost) {
    const { body } = csfTools(host).loadCsf(content, { fileName, makeTitle: (title) => title })._ast.program;
    const exported = body.find((node) => node.type === 'ExportDefaultDeclaration');
    if (!exported) return;
    let meta = exported.declaration;
    if (meta.type === 'Identifier') {
      const name = meta.name;
      const declarations = body.flatMap((node) => {
        const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
        return declaration?.type === 'VariableDeclaration' && declaration.kind === 'const'
          ? declaration.declarations
          : [];
      });
      const init = declarations.find(({ id }) => id.type === 'Identifier' && id.name === name)?.init;
      if (!init) return;
      meta = init;
    }
    while (meta.type === 'TSSatisfiesExpression' || meta.type === 'TSAsExpression') meta = meta.expression;
    if (meta.type !== 'ObjectExpression') return;
    let local: string | undefined;
    for (const prop of meta.properties) {
      if (prop.type !== 'ObjectProperty' || prop.computed) return;
      const key =
        prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'StringLiteral' ? prop.key.value : undefined;
      if (key !== 'component') continue;
      if (local || prop.value.type !== 'Identifier') return;
      local = prop.value.name;
    }
    if (!local) return;
    for (const node of body) {
      if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue;
      const spec = node.specifiers.find((item) => item.local.name === local);
      if (!spec || spec.type === 'ImportNamespaceSpecifier') continue;
      if (spec.type === 'ImportDefaultSpecifier') return { source: node.source.value, name: 'default' };
      if (spec.importKind !== 'type' && spec.imported.type === 'Identifier')
        return { source: node.source.value, name: spec.imported.name };
    }
    return;
  }

  /** A re-export or barrel is not evidence of an implementation at this path. */
  static declaresComponent(content: string, fileName: string, name: string, host?: StyleSystemHost) {
    const { body } = csfTools(host).loadCsf(content, { fileName, makeTitle: (title) => title })._ast.program;
    const target = body.find((node) => node.type === 'ExportDefaultDeclaration')?.declaration;
    const alias = name === 'default' && target?.type === 'Identifier' ? target.name : undefined;
    return body.some((node) => {
      const named = node.type === 'ExportNamedDeclaration';
      const declaration = named || node.type === 'ExportDefaultDeclaration' ? node.declaration : node;
      if (!declaration || (!alias && (name === 'default' ? declaration !== target : !named))) return false;
      if (declaration.type === 'ClassDeclaration' || declaration.type === 'FunctionDeclaration')
        return declaration === target || declaration.id?.name === (alias ?? name);
      if (declaration.type === 'VariableDeclaration')
        return declaration.declarations.some(
          ({ id, init }) =>
            id.type === 'Identifier' &&
            id.name === (alias ?? name) &&
            init &&
            ['ArrowFunctionExpression', 'FunctionExpression', 'CallExpression'].includes(init.type),
        );
      return (
        declaration === target &&
        name === 'default' &&
        ['ArrowFunctionExpression', 'FunctionExpression', 'CallExpression'].includes(declaration.type)
      );
    });
  }

  private componentIndex: Map<string, ComponentInfo> = new Map();
  private monorepoRoot: string;
  private initialized = false;
  /** Last initialization result for error reporting */
  private lastInitResult: InitializationResult | null = null;
  private readonly config: StoriesIndexServiceConfig;

  /**
   * Creates a new StoriesIndexService instance
   */
  private requireHost(): StyleSystemHost {
    return requireStyleSystemHost(this.config.host, 'StoriesIndexService');
  }

  constructor(config: StoriesIndexServiceConfig = {}) {
    this.config = config;
    this.monorepoRoot =
      config.workspaceRoot && config.host
        ? config.host.path.resolve(config.workspaceRoot)
        : (config.workspaceRoot ?? '');
  }

  /**
   * Initialize the index by scanning all .stories files.
   * @returns Initialization result with success/failure statistics
   */
  async initialize(): Promise<InitializationResult> {
    if (this.initialized && this.lastInitResult) {
      return this.lastInitResult;
    }

    const host = this.requireHost();
    const { fs, path } = host;
    this.monorepoRoot = this.config.workspaceRoot
      ? await fs.realpath(path.resolve(this.config.workspaceRoot))
      : await TemplatesManagerService.getWorkspaceRoot(undefined, host);
    log.debug('[StoriesIndexService] Initializing story index...');

    const storyFiles = await this.findStoryFiles();
    log.debug(`[StoriesIndexService] Found ${storyFiles.length} story files`);

    const failures: Array<{ filePath: string; error: string }> = [];
    const successCount = await this.indexStoryFiles(storyFiles, failures);
    failures.sort((left, right) => left.filePath.localeCompare(right.filePath));

    this.initialized = true;

    // Store and return result
    this.lastInitResult = {
      totalFiles: storyFiles.length,
      successCount,
      failureCount: failures.length,
      failures,
    };

    // Log summary
    if (failures.length > 0) {
      log.warn(
        `[StoriesIndexService] Indexed ${successCount}/${storyFiles.length} files successfully. ${failures.length} files failed.`,
      );
    } else {
      log.debug(`[StoriesIndexService] Indexed ${this.componentIndex.size} components successfully`);
    }

    return this.lastInitResult;
  }

  /**
   * Get the last initialization result.
   * @returns Initialization result or null if not initialized
   */
  getLastInitResult(): InitializationResult | null {
    return this.lastInitResult;
  }

  private async findStoryFiles(): Promise<string[]> {
    const roots = (this.config.searchRoots ?? [this.monorepoRoot]).map((root) =>
      this.requireHost().path.isAbsolute(root)
        ? this.requireHost().path.resolve(root)
        : this.requireHost().path.resolve(this.monorepoRoot, root),
    );
    const scanned = await Promise.all(
      roots.map((root) =>
        glob(STORY_GLOB, {
          cwd: root,
          ignore: STORY_GLOB_IGNORES,
          absolute: true,
        }),
      ),
    );
    const explicitFiles = (this.config.storyFiles ?? [])
      .map((filePath) =>
        this.requireHost().path.isAbsolute(filePath)
          ? this.requireHost().path.resolve(filePath)
          : this.requireHost().path.resolve(this.monorepoRoot, filePath),
      )
      .filter((filePath) => /\.stories\.(?:ts|tsx)$/.test(filePath));

    return [...new Set([...scanned.flat(), ...explicitFiles])].sort();
  }

  private indexConcurrency(): number {
    const configured = this.config.concurrency ?? DEFAULT_INDEX_CONCURRENCY;
    if (!Number.isFinite(configured)) return DEFAULT_INDEX_CONCURRENCY;
    return Math.min(MAX_INDEX_CONCURRENCY, Math.max(1, Math.floor(configured)));
  }

  private async indexStoryFiles(
    storyFiles: string[],
    failures: Array<{ filePath: string; error: string }>,
  ): Promise<number> {
    let nextIndex = 0;
    let successCount = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < storyFiles.length) {
        const filePath = storyFiles[nextIndex];
        nextIndex += 1;
        if (!filePath) continue;

        try {
          await this.indexStoryFile(filePath);
          successCount += 1;
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          log.error(`[StoriesIndexService] Error indexing ${filePath}: ${errorMessage}`);
          failures.push({ filePath, error: errorMessage });
        }
      }
    };
    const workerCount = Math.min(this.indexConcurrency(), storyFiles.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return successCount;
  }

  /**
   * Index a single story file using storybook/internal/csf-tools.
   *
   * File reads remain cheap enough to hash on every new index. The expensive CSF
   * parse is shared by content hash across service instances and concurrent rules.
   */
  private async indexStoryFile(filePath: string): Promise<void> {
    await this.assertContainedStory(filePath);
    const content = await this.requireHost().fs.readFile(filePath, 'utf-8');
    const fileHash = await this.hashContent(content);
    const cached = StoriesIndexService.storyParseCache.get(filePath);
    if (cached?.fileHash === fileHash) {
      if (cached.component) this.storeComponent(cached.component);
      return;
    }

    const inFlightKey = `${filePath}\u0000${fileHash}`;
    let parsePromise = StoriesIndexService.storyParseInFlight.get(inFlightKey);
    if (!parsePromise) {
      parsePromise = Promise.resolve().then(() => this.parseStoryFile(filePath, content, fileHash));
      StoriesIndexService.storyParseInFlight.set(inFlightKey, parsePromise);
    }

    let component: ComponentInfo | null;
    try {
      component = await parsePromise;
    } finally {
      if (StoriesIndexService.storyParseInFlight.get(inFlightKey) === parsePromise) {
        StoriesIndexService.storyParseInFlight.delete(inFlightKey);
      }
    }

    const current = StoriesIndexService.storyParseCache.get(filePath);
    if (current === cached || current?.fileHash === fileHash) {
      StoriesIndexService.storyParseCache.set(filePath, { fileHash, component });
    }
    if (component) this.storeComponent(component);
  }

  private async assertContainedStory(filePath: string): Promise<void> {
    if (!this.config.workspaceRoot) return;
    const { fs, path } = this.requireHost();
    const [root, story] = await Promise.all([fs.realpath(this.monorepoRoot), fs.realpath(filePath)]);
    if (!isContained(root, story, path)) throw new Error('Story must remain inside the configured workspace root.');
  }

  private storeComponent(component: ComponentInfo): void {
    this.componentIndex.set(this.requireHost().path.resolve(component.filePath), component);
  }

  private parseStoryFile(filePath: string, content: string, fileHash: string): ComponentInfo | null {
    // Repository lint wants `export const meta = {...}; export default meta;`. csf-tools resolves a default alias
    // only from a plain declaration (and would list the named one as a story), so parse it as `const meta`.
    const alias = /^export\s+default\s+([A-Za-z_$][\w$]*)\s*(?:;\s*)?$/m.exec(content)?.[1];
    const parsable = alias
      ? content.replace(new RegExp(`^export\\s+(const|let|var)\\s+(${alias.replaceAll('$', '\\$')})\\b`, 'm'), '$1 $2')
      : content;
    const csf = csfTools(this.requireHost()).loadCsf(parsable, {
      fileName: filePath,
      makeTitle: (title) => title,
    });
    csf.parse();

    if (!csf.meta?.title) {
      log.warn(`[StoriesIndexService] No valid meta title in ${filePath}`);
      return null;
    }

    const stories = csf.stories.map((story) => story.name).filter((name): name is string => !!name);
    const storyExports = Object.keys((csf as unknown as { _storyExports: Record<string, unknown> })._storyExports);
    const tags: string[] = Array.isArray(csf.meta.tags)
      ? csf.meta.tags.filter((tag): tag is string => typeof tag === 'string')
      : [];
    const description = this.extractDescription(content, csf.meta as unknown as Record<string, unknown>);
    const meta: StoryMeta = { title: csf.meta.title, tags };

    return {
      title: meta.title,
      filePath,
      fileHash,
      tags,
      stories,
      storyExports,
      meta,
      description,
    };
  }

  /**
   * Extract component description from file header JSDoc or meta.parameters.docs.description.
   *
   * Priority:
   * 1. meta.parameters.docs.description.component (Storybook standard)
   * 2. File header JSDoc comment (first block comment in file)
   *
   * @param content - Raw file content
   * @param meta - Parsed meta object from csf-tools
   * @returns Description string or undefined
   */
  private extractDescription(content: string, meta: Record<string, unknown>): string | undefined {
    // Priority 1: Check meta.parameters.docs.description.component
    const parameters = meta?.parameters as Record<string, unknown> | undefined;
    const docs = parameters?.docs as Record<string, unknown> | undefined;
    const descriptionObj = docs?.description as Record<string, unknown> | undefined;
    const docsDescription = descriptionObj?.component;
    if (typeof docsDescription === 'string' && docsDescription.trim()) {
      return docsDescription.trim();
    }

    // Priority 2: Extract file header JSDoc comment
    // Look for the first block comment at the start of the file (after optional whitespace)
    const jsDocMatch = content.match(/^\s*\/\*\*([\s\S]*?)\*\//);
    if (jsDocMatch?.[1]) {
      // Clean up JSDoc formatting: remove leading asterisks and normalize whitespace
      const description = jsDocMatch[1]
        .trim()
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, '').trim())
        .filter((line) => !line.startsWith('@')) // Remove JSDoc tags
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (description) {
        return description;
      }
    }

    return undefined;
  }

  /**
   * Hash file content for cache invalidation
   */
  private hashContent(content: string): Promise<string> {
    return sha256Hex(content);
  }

  /**
   * Get all components filtered by tags
   * @param tags - Optional array of tags to filter by
   * @returns Array of matching components
   */
  getComponentsByTags(tags?: string[]): ComponentInfo[] {
    const components = this.getAllComponents();

    if (!tags || tags.length === 0) {
      return components;
    }

    return components.filter((component) => tags.some((tag) => component.tags.includes(tag)));
  }

  /**
   * Get component by title
   * @param title - Exact title to match (e.g., "Components/Button")
   * @returns Component info or undefined
   */
  getComponentByTitle(title: string): ComponentInfo | undefined {
    return this.unique(this.getAllComponents().filter((component) => component.title === title));
  }

  private unique(matches: ComponentInfo[]) {
    if (matches.length > 1)
      throw new Error(
        'ambiguous-story: ' +
          JSON.stringify(
            matches.flatMap((component) =>
              component.storyExports.map((storyExport) => ({ storyPath: component.filePath, storyExport })),
            ),
          ),
      );
    return matches[0];
  }

  /**
   * Find component by partial name match
   * @param name - Partial name to search for
   * @returns First matching component or undefined
   */
  findComponentByName(name: string, preferredAppPath?: string): ComponentInfo | undefined {
    const lowerName = name.toLowerCase();
    const components = this.getAllComponents();
    const { path } = this.requireHost();
    const preferredPath = preferredAppPath ? path.resolve(this.monorepoRoot, preferredAppPath) + path.sep : undefined;
    const componentGroups = preferredPath
      ? [
          components.filter((component) => component.filePath.startsWith(preferredPath)),
          components.filter((component) => !component.filePath.startsWith(preferredPath)),
        ]
      : [components];

    for (const group of componentGroups) {
      for (const match of [
        (segments: string[]) => segments.at(-1) === lowerName,
        (segments: string[]) => segments.includes(lowerName),
        (segments: string[]) => segments.at(-1)?.includes(lowerName),
      ]) {
        const matches = group.filter((component) => match(component.title.toLowerCase().split('/')));
        if (matches.length) return this.unique(matches);
      }
    }
    return undefined;
  }

  /**
   * Refresh a specific file if it has changed
   * @param filePath - Absolute path to story file
   * @returns True if file was updated, false if unchanged
   */
  async refreshFile(filePath: string): Promise<boolean> {
    await this.assertContainedStory(filePath);
    const content = await this.requireHost().fs.readFile(filePath, 'utf-8');
    const newHash = await this.hashContent(content);

    // Find existing component with this file path
    const existingComponent = this.getAllComponents().find((c) => c.filePath === filePath);

    if (existingComponent && existingComponent.fileHash === newHash) {
      // No changes
      return false;
    }

    // Re-index the file
    await this.indexStoryFile(filePath);
    return true;
  }

  /** Get one indexed component by its canonical story file path. */
  getComponentByFilePath(filePath: string): ComponentInfo | undefined {
    return this.componentIndex.get(this.requireHost().path.resolve(this.monorepoRoot, filePath));
  }

  /**
   * Get all indexed components
   * @returns Array of all component info objects
   */
  getAllComponents(): ComponentInfo[] {
    return Array.from(this.componentIndex.values());
  }

  /**
   * Clear the index (useful for testing)
   */
  clear(): void {
    this.componentIndex.clear();
    this.initialized = false;
    this.lastInitResult = null;
  }

  /**
   * Get all unique tags from indexed components
   * @returns Sorted array of unique tag names
   */
  getAllTags(): string[] {
    const tagSet = new Set<string>();

    for (const component of this.componentIndex.values()) {
      for (const tag of component.tags) {
        tagSet.add(tag);
      }
    }

    return Array.from(tagSet).sort();
  }
}
