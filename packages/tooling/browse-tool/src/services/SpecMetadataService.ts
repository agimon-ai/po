/**
 * SpecMetadataService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Constructor injection; createBrowseRuntime wires the instances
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

import type { ArgsSchema, PlaywrightMcpConfig, SpecMetadata } from '../types/index.js';
import type { ISpecBundlerService } from './SpecBundlerService.js';

export interface SpecMetadataFs {
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
}

export interface ISpecMetadataService {
  /**
   * Extracts metadata from a spec file including argsSchema and envPrefix exports.
   * Returns defaults if exports don't exist.
   */
  extractSpecMetadata(specPath: string): Promise<SpecMetadata>;

  /**
   * Loads Playwright MCP configuration from playwright.config.ts.
   * Extracts the mcpConfig export if present.
   */
  loadPlaywrightConfig(configPath: string): Promise<PlaywrightMcpConfig>;

  /**
   * Parses environment variables matching a prefix into an args object.
   * Maps ENVPREFIX_FIELDNAME to { fieldName: value }.
   */
  parseArgsFromEnv(
    schema: ArgsSchema,
    envPrefix: string,
    env?: Readonly<Record<string, string | undefined>>,
  ): Record<string, unknown>;
}

export class SpecMetadataService implements ISpecMetadataService {
  constructor(
    private readonly bundler: ISpecBundlerService,
    private readonly fs: SpecMetadataFs,
    private readonly readEnv: () => Readonly<Record<string, string | undefined>> = () => ({}),
    private readonly logger?: Pick<import('./TelemetryService.js').ITelemetryService, 'log'>,
  ) {}

  /**
   * Extracts metadata from a spec file including argsSchema and envPrefix exports.
   * Bundles the spec file and dynamically imports it to extract exports.
   */
  async extractSpecMetadata(specPath: string): Promise<SpecMetadata> {
    const bundleResult = await this.bundler.bundle(specPath);

    try {
      // Import the bundled spec to access its exports
      const specModule = (await import(`${bundleResult.outputPath}?t=${Date.now()}`)) as {
        argsSchema?: ArgsSchema;
        envPrefix?: string;
      };

      const argsSchema = specModule.argsSchema ?? null;
      const envPrefix = specModule.envPrefix ?? null;
      const hasDynamicArgs = argsSchema !== null;

      return {
        argsSchema,
        envPrefix,
        hasDynamicArgs,
      };
    } catch {
      this.logger?.log('warn', 'Spec import failed; using default argument metadata.');
      return {
        argsSchema: null,
        envPrefix: null,
        hasDynamicArgs: false,
      };
    } finally {
      await bundleResult.cleanup();
    }
  }

  /**
   * Loads Playwright MCP configuration from playwright.config.ts.
   * Uses regex parsing for safety instead of dynamic import.
   */
  async loadPlaywrightConfig(configPath: string): Promise<PlaywrightMcpConfig> {
    try {
      const content = await this.fs.readFile(configPath, 'utf-8');

      const config: PlaywrightMcpConfig = {};

      // Extract baseURL from use.baseURL
      const baseURLMatch = content.match(/baseURL:\s*['"`]([^'"`]+)['"`]/);
      if (baseURLMatch) {
        config.baseURL = baseURLMatch[1];
      }

      // Extract mcpConfig object if exported
      const mcpConfigMatch = content.match(/export\s+const\s+mcpConfig\s*=\s*\{([^}]+)\}/s);
      if (mcpConfigMatch) {
        const mcpBlock = mcpConfigMatch[1];

        // Extract setupFile
        const setupFileMatch = mcpBlock.match(/setupFile:\s*['"`]([^'"`]+)['"`]/);
        if (setupFileMatch) {
          config.setupFile = setupFileMatch[1];
        }

        // Extract setupExport
        const setupExportMatch = mcpBlock.match(/setupExport:\s*['"`]([^'"`]+)['"`]/);
        if (setupExportMatch) {
          config.setupExport = setupExportMatch[1];
        }
      }

      // Extract webServer config
      const webServerMatch = content.match(/webServer:\s*\{([^}]+(?:\{[^}]*\}[^}]*)*)\}/s);
      if (webServerMatch) {
        const webServerBlock = webServerMatch[1];

        const commandMatch = webServerBlock.match(/command:\s*['"`]([^'"`]+)['"`]/);
        const urlMatch = webServerBlock.match(/url:\s*['"`]([^'"`]+)['"`]/);
        const reuseMatch = webServerBlock.match(/reuseExistingServer:\s*(true|false)/);
        const timeoutMatch = webServerBlock.match(/timeout:\s*(\d+)/);
        const cwdMatch = webServerBlock.match(/cwd:\s*['"`]([^'"`]+)['"`]/);

        if (commandMatch && urlMatch) {
          config.webServer = {
            command: commandMatch[1],
            url: urlMatch[1],
            reuseExistingServer: reuseMatch ? reuseMatch[1] === 'true' : undefined,
            timeout: timeoutMatch ? Number.parseInt(timeoutMatch[1], 10) : undefined,
            cwd: cwdMatch ? cwdMatch[1] : undefined,
          };
        }
      }

      return config;
    } catch {
      this.logger?.log('warn', 'Spec config could not be read or parsed; using defaults.');
      return {};
    }
  }

  /**
   * Parses environment variables matching a prefix into an args object.
   * Converts ENVPREFIX_FIELD_NAME to { fieldName: value }.
   *
   * Example:
   * - envPrefix: 'SPEC_LOGIN_'
   * - env: { SPEC_LOGIN_USERNAME: 'test', SPEC_LOGIN_PASSWORD: 'secret' }
   * - result: { username: 'test', password: 'secret' }
   */
  parseArgsFromEnv(
    schema: ArgsSchema,
    envPrefix: string,
    env: Readonly<Record<string, string | undefined>> = this.readEnv(),
  ): Record<string, unknown> {
    const args: Record<string, unknown> = {};
    const prefix = envPrefix.toUpperCase();

    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith(prefix) && value !== undefined) {
        // Remove prefix and convert to camelCase
        const fieldName = this.envKeyToFieldName(key.slice(prefix.length));
        args[fieldName] = this.parseEnvValue(value);
      }
    }

    // Validate against schema if provided
    try {
      return schema.parse(args) as Record<string, unknown>;
    } catch {
      // Return parsed args even if validation fails
      // Caller can handle validation errors
      return args;
    }
  }

  /**
   * Converts SNAKE_CASE environment variable suffix to camelCase field name.
   * Example: USER_NAME -> userName
   */
  private envKeyToFieldName(envKey: string): string {
    return envKey
      .toLowerCase()
      .split('_')
      .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join('');
  }

  /**
   * Parses environment variable value to appropriate type.
   * Handles booleans, numbers, and JSON objects.
   */
  private parseEnvValue(value: string): unknown {
    // Boolean
    if (value.toLowerCase() === 'true') return true;
    if (value.toLowerCase() === 'false') return false;

    // Number
    const num = Number(value);
    if (!Number.isNaN(num) && value.trim() !== '') return num;

    // JSON object/array
    if ((value.startsWith('{') && value.endsWith('}')) || (value.startsWith('[') && value.endsWith(']'))) {
      try {
        return JSON.parse(value);
      } catch {
        // Not valid JSON, return as string
      }
    }

    // Default to string
    return value;
  }
}
