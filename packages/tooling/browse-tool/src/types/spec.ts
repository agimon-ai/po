/**
 * Spec Types - Type definitions for enhanced spec execution
 *
 * DESIGN PATTERNS:
 * - Interface-based type definitions for type safety
 * - Separation of concerns: metadata, config, filtering, project info
 *
 * CODING STANDARDS:
 * - All interfaces have JSDoc documentation
 * - Types use 'interface' for object shapes
 * - Optional properties marked with '?'
 *
 * AVOID:
 * - Using 'type' for object shapes (prefer interface)
 * - Using 'any' type
 */

/**
 * Generic schema interface for argument validation.
 * Compatible with Zod schemas - uses parse method for validation.
 */
export interface ArgsSchema {
  /** Parse and validate input data, throws on invalid input */
  parse(data: unknown): Record<string, unknown>;
  /** Safe parse that returns success/error result */
  safeParse?(data: unknown): { success: boolean; data?: Record<string, unknown>; error?: unknown };
}

/**
 * Metadata extracted from a spec file.
 * Contains information about dynamic arguments and environment prefix.
 */
export interface SpecMetadata {
  /** Schema for spec arguments validation (compatible with Zod) */
  argsSchema: ArgsSchema | null;
  /** Environment variable prefix for argument parsing (e.g., 'SPEC_LOGIN_') */
  envPrefix: string | null;
  /** Whether the spec has dynamic arguments */
  hasDynamicArgs: boolean;
}

/**
 * Web server configuration for starting a dev server before running specs.
 * Compatible with Playwright's webServer config.
 */
export interface WebServerConfig {
  /** Command to start the server (e.g., 'npm run dev') */
  command: string;
  /** URL to wait for before running tests */
  url: string;
  /** Whether to reuse an existing server if one is running */
  reuseExistingServer?: boolean;
  /** Timeout in milliseconds to wait for the server to start */
  timeout?: number;
  /** Working directory for the server command */
  cwd?: string;
}

/**
 * Playwright MCP configuration extracted from playwright.config.ts.
 * Contains MCP-specific settings for spec execution.
 */
export interface PlaywrightMcpConfig {
  /** Base URL for relative navigation */
  baseURL?: string;
  /** Path to setup file to run before specs */
  setupFile?: string;
  /** Export name in setup file (default: 'default') */
  setupExport?: string;
  /** Web server configuration */
  webServer?: WebServerConfig;
}

/**
 * Filter options for selecting which tests to run.
 * Multiple filters are combined with AND logic.
 */
export interface TestFilter {
  /** Filter by exact test name */
  testName?: string;
  /** Filter by regex pattern on full test title */
  testPattern?: string;
  /** Run only tests marked with test.only() */
  onlyMarked?: boolean;
  /** Filter by describe block name pattern */
  describeFilter?: string;
}

/**
 * E2E project configuration for multi-project test setups.
 * Represents a logical grouping of specs within a project.
 */
export interface E2EProject {
  /** Project name (e.g., 'desktop', 'mobile') */
  name: string;
  /** Project root path */
  path: string;
  /** Path to playwright.config.ts */
  configPath?: string;
  /** Test directory relative to project path */
  testDir?: string;
  /** List of spec files in this project */
  specs: SpecInfo[];
}

/**
 * Information about a single spec file.
 * Used for listing and selecting specs to run.
 */
export interface SpecInfo {
  /** Spec file name without path */
  name: string;
  /** Absolute path to the spec file */
  path: string;
  /** Path relative to project root */
  relativePath: string;
  /** Whether the spec exports an argsSchema */
  hasArgsSchema: boolean;
  /** Number of tests in the spec */
  testCount: number;
}
