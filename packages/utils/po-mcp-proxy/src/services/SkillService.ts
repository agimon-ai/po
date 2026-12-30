/**
 * SkillService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Lazy loading pattern for skill discovery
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

import { SkillLoadError } from '../dataTypes/SkillLoadError';
import { type ProxyFileSystem, type ProxyHostService, requireProxyHost } from '../host';
import type { Skill } from '../types';
import { parseFrontMatter } from '../utils';
import type { LoggerLike } from './logger';

type FileSnapshot = Map<string, number>;

/**
 * Check if a path exists asynchronously
 * @param path - Path to check
 * @returns true if path exists, false otherwise
 * @throws Error for unexpected filesystem errors (permission denied, etc.)
 */
async function pathExists(fs: ProxyFileSystem, path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch (error) {
    // ENOENT means path doesn't exist - this is expected
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    // For other errors (permission denied, etc.), rethrow with context
    throw new Error(
      `Failed to check path existence for "${path}": ${error instanceof Error ? error.message : 'Unknown error'}`,
    );
  }
}

/**
 * Service for loading and managing skills from configured skill directories.
 *
 * Skills are markdown files with YAML frontmatter that can be invoked via
 * the skill__ prefix in describe_tools and use_tool.
 *
 * Skills are only enabled when explicitly configured via the `skills.paths` array
 * in the MCP config.
 *
 * @example
 * // Config with skills enabled:
 * // skills:
 * //   paths:
 * //     - ".claude/skills"
 * //     - "/absolute/path/to/skills"
 *
 * const skillService = new SkillService('/project/root', ['.claude/skills']);
 * const skills = await skillService.getSkills();
 */
export class SkillService {
  private cwd: string;
  private skillPaths: string[];
  private cachedSkills: Skill[] | null = null;
  private skillsByName: Map<string, Skill> | null = null;
  private watchGeneration = 0;
  private readonly watchLoops = new Set<Promise<void>>();
  /** Active file watchers for skill directories */
  private watchers: AbortController[] = [];
  /** Polling timers used when native file watching is unavailable */
  private pollingTimers: ReturnType<typeof setInterval>[] = [];
  /** Callback invoked when cache is invalidated due to file changes */
  private onCacheInvalidated?: () => void;
  private logger: LoggerLike;
  private readonly host?: ProxyHostService;

  /**
   * Creates a new SkillService instance
   * @param cwd - Current working directory for resolving relative paths
   * @param skillPaths - Array of paths to skills directories
   * @param options - Optional configuration
   * @param options.onCacheInvalidated - Callback invoked when cache is invalidated due to file changes
   */
  constructor(
    cwd: string,
    skillPaths: string[],
    options?: { onCacheInvalidated?: () => void; host?: ProxyHostService },
    logger: LoggerLike = console,
  ) {
    this.cwd = cwd;
    this.skillPaths = skillPaths;
    this.onCacheInvalidated = options?.onCacheInvalidated;
    this.host = options?.host;
    this.logger = logger;
  }

  /**
   * Get all available skills from configured directories.
   * Results are cached after first load.
   *
   * Skills from earlier entries in the config take precedence over
   * skills with the same name from later entries.
   *
   * @returns Array of loaded skills
   * @throws SkillLoadError if a critical error occurs during loading
   */
  async getSkills(): Promise<Skill[]> {
    if (this.cachedSkills !== null) {
      return this.cachedSkills;
    }

    const skills: Skill[] = [];
    const loadedSkillNames = new Set<string>();

    // Load skills from all configured paths in parallel
    const allDirSkills = await Promise.all(
      this.skillPaths.map(async (skillPath) => {
        const host = requireProxyHost(this.host);
        const skillsDir = host.path.isAbsolute(skillPath) ? skillPath : host.path.join(this.cwd, skillPath);
        return this.loadSkillsFromDirectory(skillsDir, 'project');
      }),
    );

    // Merge results while preserving precedence (earlier paths take priority)
    for (const dirSkills of allDirSkills) {
      for (const skill of dirSkills) {
        if (!loadedSkillNames.has(skill.name)) {
          skills.push(skill);
          loadedSkillNames.add(skill.name);
        }
      }
    }

    this.cachedSkills = skills;
    this.skillsByName = new Map(skills.map((skill) => [skill.name, skill]));
    return skills;
  }

  /**
   * Get a specific skill by name with O(1) lookup from cache.
   * @param name - The skill name (without skill__ prefix)
   * @returns The skill if found, undefined otherwise
   */
  async getSkill(name: string): Promise<Skill | undefined> {
    // Ensure cache is populated
    if (this.skillsByName === null) {
      await this.getSkills();
    }
    return this.skillsByName?.get(name);
  }

  /**
   * Clears the cached skills to force a fresh reload on the next getSkills() or getSkill() call.
   * Use this when skill files have been modified on disk.
   */
  clearCache(): void {
    this.cachedSkills = null;
    this.skillsByName = null;
  }

  /**
   * Starts watching skill directories for changes to SKILL.md files.
   * When changes are detected, the cache is automatically invalidated.
   *
   * Uses Node.js fs.watch with recursive option for efficient directory monitoring.
   * Only invalidates cache when SKILL.md files are modified.
   *
   * @example
   * const skillService = new SkillService(cwd, skillPaths, {
   *   onCacheInvalidated: () => console.log('Skills cache invalidated')
   * });
   * await skillService.startWatching();
   */
  async startWatching(): Promise<void> {
    // Stop any existing watchers first
    this.stopWatching();
    const generation = this.watchGeneration;

    // Check all directories exist in parallel
    const existenceChecks = await Promise.all(
      this.skillPaths.map(async (skillPath) => {
        const host = requireProxyHost(this.host);
        const skillsDir = host.path.isAbsolute(skillPath) ? skillPath : host.path.join(this.cwd, skillPath);
        return { skillsDir, exists: await pathExists(host.fs, skillsDir) };
      }),
    );

    // Start watchers for existing directories
    for (const { skillsDir, exists } of existenceChecks) {
      if (generation !== this.watchGeneration) return;
      if (!exists) continue;

      const abortController = new AbortController();
      this.watchers.push(abortController);

      // Start watching in background (don't await)
      const loop = this.watchDirectory(skillsDir, abortController.signal).catch((error) => {
        // Only log if not aborted
        if (!abortController.signal.aborted && error?.name !== 'AbortError') {
          if (this.isWatchResourceLimitError(error)) {
            return this.startPollingDirectory(skillsDir, abortController.signal).catch((cause) => {
              if (!abortController.signal.aborted) this.logger.warn('Polling startup failed: ' + String(cause));
            });
          }
          this.logger.warn(
            `[skill-watcher] Error watching ${skillsDir}: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
        }
      });
      this.watchLoops.add(loop);
      void loop.finally(() => this.watchLoops.delete(loop));
    }
  }

  /**
   * Stops all active file watchers.
   * Should be called when the service is being disposed.
   */
  stopWatching(): void {
    this.watchGeneration++;
    for (const controller of this.watchers) {
      controller.abort();
    }
    this.watchers = [];

    for (const timer of this.pollingTimers) {
      clearInterval(timer);
    }
    this.pollingTimers = [];
  }

  async dispose(): Promise<void> {
    this.stopWatching();
    await Promise.all(this.watchLoops);
  }

  /**
   * Watches a directory for changes to SKILL.md files.
   * @param dirPath - Directory path to watch
   * @param signal - AbortSignal to stop watching
   */
  private async watchDirectory(dirPath: string, signal: AbortSignal): Promise<void> {
    const watcher = requireProxyHost(this.host).fs.watch(dirPath, { recursive: true, signal });

    for await (const event of watcher) {
      if (signal.aborted) return;
      if (!event.filename || event.filename.endsWith('SKILL.md')) {
        this.invalidateCache();
      }
    }
  }

  private invalidateCache(): void {
    this.clearCache();
    this.onCacheInvalidated?.();
  }

  private isWatchResourceLimitError(error: unknown): boolean {
    return error instanceof Error && 'code' in error && (error.code === 'EMFILE' || error.code === 'ENOSPC');
  }

  private startPollingDirectory(dirPath: string, signal: AbortSignal): Promise<void> {
    return this.createSkillSnapshot(dirPath, signal).then((initialSnapshot) => {
      if (signal.aborted) return;
      let previousSnapshot = initialSnapshot;
      const timer = setInterval(() => {
        if (signal.aborted) {
          clearInterval(timer);
          return;
        }

        void this.createSkillSnapshot(dirPath, signal)
          .then((nextSnapshot) => {
            if (!signal.aborted && !this.snapshotsEqual(previousSnapshot, nextSnapshot)) {
              previousSnapshot = nextSnapshot;
              this.invalidateCache();
            }
          })
          .catch((error) => {
            this.logger.warn(
              `[skill-watcher] Polling failed for ${dirPath}: ${error instanceof Error ? error.message : 'Unknown error'}`,
            );
          });
      }, 3000);

      this.pollingTimers.push(timer);
      signal.addEventListener(
        'abort',
        () => {
          clearInterval(timer);
          this.pollingTimers = this.pollingTimers.filter((activeTimer) => activeTimer !== timer);
        },
        { once: true },
      );
    });
  }

  private async createSkillSnapshot(dirPath: string, signal: AbortSignal): Promise<FileSnapshot> {
    const snapshot = new Map<string, number>();
    await this.collectSkillSnapshots(dirPath, snapshot, signal);
    return snapshot;
  }

  private async collectSkillSnapshots(dirPath: string, snapshot: FileSnapshot, signal: AbortSignal): Promise<void> {
    let entries: string[];
    try {
      const host = requireProxyHost(this.host);
      entries = await host.fs.readdir(dirPath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return;
      }
      throw error;
    }

    await Promise.all(
      entries.map(async (entry) => {
        if (signal.aborted) return;
        const entryPath = requireProxyHost(this.host).path.join(dirPath, entry);
        const entryStat = await requireProxyHost(this.host).fs.stat(entryPath);
        if (signal.aborted) return;
        if (entryStat.isDirectory()) {
          await this.collectSkillSnapshots(entryPath, snapshot, signal);
          return;
        }

        if (entry === 'SKILL.md') {
          snapshot.set(entryPath, entryStat.mtimeMs);
        }
      }),
    );
  }

  private snapshotsEqual(left: FileSnapshot, right: FileSnapshot): boolean {
    if (left.size !== right.size) {
      return false;
    }

    for (const [filePath, mtimeMs] of left) {
      if (right.get(filePath) !== mtimeMs) {
        return false;
      }
    }

    return true;
  }

  /**
   * Load skills from a directory.
   * Supports both flat structure (SKILL.md) and nested structure (name/SKILL.md).
   *
   * @param dirPath - Path to the skills directory
   * @param location - Whether this is a 'project' or 'user' skill directory
   * @returns Array of successfully loaded skills (skips invalid skills)
   * @throws SkillLoadError if there's a critical I/O error
   *
   * @example
   * // Load skills from project directory
   * const skills = await this.loadSkillsFromDirectory('/path/to/.claude/skills', 'project');
   * // Returns: [{ name: 'pdf', description: '...', location: 'project', ... }]
   */
  private async loadSkillsFromDirectory(dirPath: string, location: 'project' | 'user'): Promise<Skill[]> {
    const skills: Skill[] = [];

    try {
      if (!(await pathExists(requireProxyHost(this.host).fs, dirPath))) {
        return skills;
      }
    } catch (error) {
      // Permission or other filesystem errors when checking directory existence
      throw new SkillLoadError({
        message: `Cannot access skills directory: ${error instanceof Error ? error.message : 'Unknown error'}`,
        filePath: dirPath,
        cause: error instanceof Error ? error : undefined,
      });
    }

    let entries: string[];
    try {
      entries = await requireProxyHost(this.host).fs.readdir(dirPath);
    } catch (error) {
      throw new SkillLoadError({
        message: `Failed to read skills directory: ${error instanceof Error ? error.message : 'Unknown error'}`,
        filePath: dirPath,
        cause: error instanceof Error ? error : undefined,
      });
    }

    // Stat all entries in parallel
    const entryStats = await Promise.all(
      entries.map(async (entry) => {
        const host = requireProxyHost(this.host);
        const entryPath = host.path.join(dirPath, entry);
        try {
          return { entry, entryPath, stat: await host.fs.stat(entryPath), error: null };
        } catch (error) {
          this.logger.warn(`Skipping entry ${entryPath}: ${error instanceof Error ? error.message : 'Unknown error'}`);
          return { entry, entryPath, stat: null, error };
        }
      }),
    );

    // Identify skill files to load in parallel
    const skillFilesToLoad: { filePath: string; isRootLevel: boolean }[] = [];

    for (const { entry, entryPath, stat: entryStat } of entryStats) {
      if (!entryStat) continue;

      if (entryStat.isDirectory()) {
        const skillFilePath = requireProxyHost(this.host).path.join(entryPath, 'SKILL.md');
        skillFilesToLoad.push({ filePath: skillFilePath, isRootLevel: false });
      } else if (entry === 'SKILL.md') {
        skillFilesToLoad.push({ filePath: entryPath, isRootLevel: true });
      }
    }

    // Load all skill files in parallel
    const loadResults = await Promise.all(
      skillFilesToLoad.map(async ({ filePath, isRootLevel }) => {
        try {
          // For subdirectory skills, check if file exists first
          if (!isRootLevel && !(await pathExists(requireProxyHost(this.host).fs, filePath))) {
            return null;
          }
          return await this.loadSkillFile(filePath, location);
        } catch (error) {
          this.logger.warn(
            `Skipping skill at ${filePath}: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
          return null;
        }
      }),
    );

    // Collect successful results
    for (const skill of loadResults) {
      if (skill) {
        skills.push(skill);
      }
    }

    return skills;
  }

  /**
   * Load a single skill file and parse its frontmatter.
   * Supports multi-line YAML values using literal (|) and folded (>) block scalars.
   *
   * @param filePath - Path to the SKILL.md file
   * @param location - Whether this is a 'project' or 'user' skill
   * @returns The loaded skill, or null if the file is invalid (missing required frontmatter)
   * @throws SkillLoadError if there's an I/O error reading the file
   *
   * @example
   * // Load a skill from a file
   * const skill = await this.loadSkillFile('/path/to/pdf/SKILL.md', 'project');
   * // Returns: { name: 'pdf', description: 'PDF skill', location: 'project', content: '...', basePath: '/path/to/pdf' }
   * // Returns null if frontmatter is missing name or description
   */
  private async loadSkillFile(filePath: string, location: 'project' | 'user'): Promise<Skill | null> {
    let fileContent: string;
    try {
      fileContent = await requireProxyHost(this.host).fs.readFile(filePath, 'utf-8');
    } catch (error) {
      throw new SkillLoadError({
        message: `Failed to read skill file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        filePath,
        cause: error instanceof Error ? error : undefined,
      });
    }

    // Use shared front-matter parser (supports multi-line YAML values)
    const { frontMatter, content } = parseFrontMatter(fileContent);

    if (!frontMatter || !frontMatter.name || !frontMatter.description) {
      // Return null for invalid skills - this is expected for malformed files
      // The caller can decide how to handle this (skip or report)
      return null;
    }

    return {
      name: frontMatter.name,
      description: frontMatter.description,
      location,
      content,
      basePath: requireProxyHost(this.host).path.dirname(filePath),
    };
  }
}
