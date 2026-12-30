/**
 * SpecDiscoveryService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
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

import type { Path } from 'effect';

/** Information about an e2e project */
export interface E2EProject {
  /** Project name (directory name containing playwright.config.ts) */
  name: string;
  /** Absolute path to the project directory */
  path: string;
  /** Absolute path to the playwright config file */
  configPath: string;
  /** Test directory relative to project (default: 'tests' or as configured) */
  testDir: string;
  /** List of specs in this project */
  specs: SpecInfo[];
}

/** Information about a spec file */
export interface SpecInfo {
  /** Spec file name (e.g., 'auth.spec.ts') */
  name: string;
  /** Absolute path to the spec file */
  path: string;
  /** Path relative to project root */
  relativePath: string;
  /** Whether the spec exports argsSchema for parameterization */
  hasArgsSchema: boolean;
}

/** Options for filtering specs */
export interface FilterSpecsOptions {
  /** Filter by project name */
  projectName?: string;
  /** Filter specs by name pattern (glob-like) */
  specPattern?: string;
}

export interface SpecDiscoveryFs {
  access(path: string): Promise<void>;
  readdir(path: string, options: { withFileTypes: true }): Promise<Array<{ name: string; isDirectory(): boolean }>>;
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
}

export interface ISpecDiscoveryService {
  /**
   * Discover all e2e projects (directories with playwright.config.ts) from a base path
   */
  discoverProjects(basePath?: string): Promise<E2EProject[]>;

  /**
   * Get all spec files in a project's testDir
   */
  getProjectSpecs(projectPath: string): Promise<SpecInfo[]>;

  /**
   * Get metadata for a single spec file
   */
  getSpecInfo(specPath: string, projectPath?: string): Promise<SpecInfo>;

  /**
   * Filter specs across all discovered projects
   */
  filterSpecs(basePath: string, options?: FilterSpecsOptions): Promise<SpecInfo[]>;
}

export class SpecDiscoveryService implements ISpecDiscoveryService {
  constructor(
    private readonly paths: Pick<Path.Path, 'basename' | 'dirname' | 'join' | 'relative' | 'resolve'>,
    private readonly fs: SpecDiscoveryFs,
    private readonly logger?: Pick<import('./TelemetryService.js').ITelemetryService, 'log'>,
  ) {}
  /**
   * Discover all e2e projects by finding playwright.config.ts files
   */
  async discoverProjects(basePath?: string): Promise<E2EProject[]> {
    const searchPath = basePath || this.paths.resolve('.');
    const projects: E2EProject[] = [];

    const configPaths = await this.findPlaywrightConfigs(searchPath);

    for (const configPath of configPaths) {
      const projectPath = this.paths.dirname(configPath);
      const projectName = this.paths.basename(projectPath);
      const testDir = await this.getTestDirFromConfig(configPath);

      const project: E2EProject = {
        name: projectName,
        path: projectPath,
        configPath,
        testDir,
        specs: [],
      };

      project.specs = await this.getProjectSpecs(projectPath);
      projects.push(project);
    }

    return projects;
  }

  /**
   * Get all spec files in a project's testDir
   */
  async getProjectSpecs(projectPath: string): Promise<SpecInfo[]> {
    const configPath = this.paths.join(projectPath, 'playwright.config.ts');

    if (
      !(await this.fs.access(configPath).then(
        () => true,
        () => false,
      ))
    ) {
      throw new Error(`No playwright.config.ts found in ${projectPath}`);
    }

    const testDir = await this.getTestDirFromConfig(configPath);
    const testsPath = this.paths.join(projectPath, testDir);

    const specs: SpecInfo[] = [];
    const specPaths = await this.findSpecFiles(testsPath);

    for (const specPath of specPaths) {
      const specInfo = await this.getSpecInfo(specPath, projectPath);
      specs.push(specInfo);
    }

    return specs;
  }

  /**
   * Get metadata for a single spec file
   */
  async getSpecInfo(specPath: string, projectPath?: string): Promise<SpecInfo> {
    const absolutePath = this.paths.resolve(specPath);

    if (
      !(await this.fs.access(absolutePath).then(
        () => true,
        () => false,
      ))
    ) {
      throw new Error(`Spec file not found: ${specPath}`);
    }

    const name = this.paths.basename(absolutePath);
    const relativePath = projectPath ? this.paths.relative(projectPath, absolutePath) : name;

    const hasArgsSchema = await this.checkHasArgsSchema(absolutePath);

    return {
      name,
      path: absolutePath,
      relativePath,
      hasArgsSchema,
    };
  }

  /**
   * Filter specs across all discovered projects
   */
  async filterSpecs(basePath: string, options?: FilterSpecsOptions): Promise<SpecInfo[]> {
    const projects = await this.discoverProjects(basePath);
    let filteredSpecs: SpecInfo[] = [];

    for (const project of projects) {
      if (options?.projectName && project.name !== options.projectName) {
        continue;
      }

      let specs = project.specs;

      if (options?.specPattern) {
        const pattern = this.globToRegex(options.specPattern);
        specs = specs.filter((spec) => pattern.test(spec.name) || pattern.test(spec.relativePath));
      }

      filteredSpecs = filteredSpecs.concat(specs);
    }

    return filteredSpecs;
  }

  /**
   * Recursively find all playwright.config.ts files
   */
  private async findPlaywrightConfigs(basePath: string): Promise<string[]> {
    const configs: string[] = [];
    await this.walkDirectory(basePath, (filePath, isDir) => {
      if (isDir) {
        const dirName = this.paths.basename(filePath);
        if (dirName === 'node_modules' || dirName.startsWith('.')) {
          return false;
        }
        return true;
      }

      if (this.paths.basename(filePath) === 'playwright.config.ts') {
        configs.push(filePath);
      }
      return true;
    });

    return configs;
  }

  /**
   * Recursively find all spec files (*.spec.ts)
   */
  private async findSpecFiles(testsPath: string): Promise<string[]> {
    const specs: string[] = [];
    await this.walkDirectory(testsPath, (filePath, isDir) => {
      if (isDir) {
        if (this.paths.basename(filePath) === 'node_modules') {
          return false;
        }
        return true;
      }

      if (filePath.endsWith('.spec.ts')) {
        specs.push(filePath);
      }
      return true;
    });

    return specs;
  }

  /**
   * Walk directory recursively with a callback
   * Callback returns false to skip traversing a directory
   */
  private async walkDirectory(
    dirPath: string,
    callback: (filePath: string, isDirectory: boolean) => boolean,
  ): Promise<void> {
    const entries = await this.fs
      .readdir(dirPath, { withFileTypes: true })
      .catch((error: { readonly code?: string }) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });

    for (const entry of entries) {
      const fullPath = this.paths.join(dirPath, entry.name);

      if (entry.isDirectory()) {
        const shouldTraverse = callback(fullPath, true);
        if (shouldTraverse) {
          await this.walkDirectory(fullPath, callback);
        }
      } else {
        callback(fullPath, false);
      }
    }
  }

  /**
   * Extract testDir from playwright config file
   * Falls back to 'tests' if not found
   */
  private async getTestDirFromConfig(configPath: string): Promise<string> {
    try {
      const content = await this.fs.readFile(configPath, 'utf-8');

      const testDirMatch = content.match(/testDir:\s*['"`]([^'"`]+)['"`]/);

      if (testDirMatch) {
        const testDir = testDirMatch[1];
        return testDir.replace(/^\.\//, '');
      }
    } catch (error) {
      this.logger?.log('warn', 'Cannot read Playwright configuration; using tests directory.', { exception: error });
    }

    return 'tests';
  }

  /**
   * Check if a spec file exports argsSchema
   */
  private async checkHasArgsSchema(specPath: string): Promise<boolean> {
    try {
      const content = await this.fs.readFile(specPath, 'utf-8');
      return /export\s+(const\s+)?argsSchema\b/.test(content);
    } catch {
      return false;
    }
  }

  /**
   * Convert a simple glob pattern to regex
   * Supports: * (any chars), ? (single char)
   */
  private globToRegex(pattern: string): RegExp {
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');

    return new RegExp(`^${escaped}$`, 'i');
  }
}
