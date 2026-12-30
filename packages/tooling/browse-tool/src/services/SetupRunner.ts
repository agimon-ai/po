/**
 * SetupRunner
 *
 * DESIGN PATTERNS:
 * - Service pattern for executing setup files before specs
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Single responsibility: setup file execution
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Handle dynamic imports safely
 *
 * AVOID:
 * - Mixing concerns (keep focused on setup execution)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import type { Browser, BrowserContext, Page } from 'playwright';

import type { ISpecBundlerService } from './SpecBundlerService.js';

/** Context passed to setup functions */
export interface SetupContext {
  /** Playwright Browser instance (optional for extension mode) */
  browser?: Browser;
  /** Playwright BrowserContext instance */
  context: BrowserContext;
  /** Playwright Page instance */
  page: Page;
}

/** Result of running a setup file */
export interface SetupResult {
  /** State returned by the setup function to pass to specs */
  state: Record<string, unknown>;
  /** Whether the setup was successful */
  success: boolean;
  /** Error message if setup failed */
  error?: string;
}

/** Setup function signature */
export type SetupFunction = (context: SetupContext) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface ISetupRunner {
  /**
   * Executes a setup file and returns the resulting state.
   * @param setupPath - Path to the setup file
   * @param exportName - Name of the export to call (default: 'default')
   * @param context - Browser context for setup execution
   */
  runSetup(setupPath: string, exportName: string, context: SetupContext): Promise<SetupResult>;
}

export class SetupRunner implements ISetupRunner {
  constructor(private readonly bundler: ISpecBundlerService) {}

  /**
   * Executes a setup file and returns the resulting state.
   * Bundles the setup file, imports it, and calls the specified export.
   */
  async runSetup(setupPath: string, exportName: string, context: SetupContext): Promise<SetupResult> {
    let bundleResult: { outputPath: string; cleanup: () => Promise<void> } | null = null;

    try {
      bundleResult = await this.bundler.bundle(setupPath);

      // Import the bundled setup file with cache-busting
      const setupModule = await import(`${bundleResult.outputPath}?t=${Date.now()}`);

      // Get the setup function from the module
      const setupFn = this.getSetupFunction(setupModule, exportName, setupPath);

      // Execute the setup function with context
      const result = await setupFn(context);

      // Ensure result is an object
      const state = this.validateSetupResult(result, setupPath);

      return { state, success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        state: {},
        success: false,
        error: `Setup failed for "${setupPath}": ${errorMessage}`,
      };
    } finally {
      if (bundleResult) {
        await bundleResult.cleanup();
      }
    }
  }

  /**
   * Gets the setup function from the module by export name.
   * Supports both named exports and default export.
   */
  private getSetupFunction(module: Record<string, unknown>, exportName: string, setupPath: string): SetupFunction {
    // Try the specified export name first
    if (exportName in module && typeof module[exportName] === 'function') {
      return module[exportName] as SetupFunction;
    }

    // If looking for default and it exists
    if (exportName === 'default' && 'default' in module) {
      const defaultExport = module.default;
      if (typeof defaultExport === 'function') {
        return defaultExport as SetupFunction;
      }
      throw new Error(`Default export in "${setupPath}" is not a function`);
    }

    // List available exports for better error message
    const availableExports = Object.keys(module).filter((key) => typeof module[key] === 'function');

    if (availableExports.length === 0) {
      throw new Error(`No function exports found in "${setupPath}"`);
    }

    throw new Error(
      `Export "${exportName}" not found in "${setupPath}". Available functions: ${availableExports.join(', ')}`,
    );
  }

  /**
   * Validates that the setup result is a valid object.
   */
  private validateSetupResult(result: unknown, setupPath: string): Record<string, unknown> {
    if (result === null || result === undefined) {
      return {};
    }

    if (typeof result !== 'object' || Array.isArray(result)) {
      throw new Error(`Setup function in "${setupPath}" must return an object or undefined, got ${typeof result}`);
    }

    return result as Record<string, unknown>;
  }
}
