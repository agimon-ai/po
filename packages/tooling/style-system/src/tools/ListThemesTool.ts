/**
 * ListThemesTool
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Factory pattern for service creation
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Implement Tool interface from ../types
 * - Use TOOL_NAME constant with snake_case (e.g., 'list_themes')
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 * - Delegate complex logic to services
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 * - Missing input validation
 */

import { requireStyleSystemHost, type StyleSystemHost } from '../services/host';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { TemplatesManagerService } from '../utils/TemplatesManagerService';
import { getAppDesignSystemConfig, resolveStyleSystemThemePath, StyleSystemConfigLoader } from '../config';
import { ThemeServiceFactory } from '../services/ThemeService';
import type { Tool, ToolDefinition } from '../types';

/**
 * Input parameters for ListThemesTool
 */
interface ListThemesInput {
  appPath?: string;
}

/**
 * Tool to list all available theme configurations.
 *
 * Reads themes from CSS files configured in the app's project.json
 * style-system config. Themes are extracted by parsing CSS class selectors
 * that contain color variable definitions.
 *
 * @example
 * ```typescript
 * const tool = new ListThemesTool();
 * const result = await tool.execute({ appPath: 'apps/my-app' });
 * // Returns: { themes: [{ name: 'slate', ... }, { name: 'blue', ... }], source: 'css-file' }
 * ```
 */
export class ListThemesTool implements Tool<ListThemesInput> {
  static readonly TOOL_NAME = 'list_themes';

  private serviceFactory: ThemeServiceFactory;

  constructor(
    serviceFactory: ThemeServiceFactory,
    private readonly configLoader?: StyleSystemConfigLoader,
    private readonly host?: StyleSystemHost,
  ) {
    this.serviceFactory = serviceFactory;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ListThemesTool.TOOL_NAME,
      description:
        "List all available theme configurations. Reads themes from CSS files configured in the app's style-system.config.yaml.",
      inputSchema: {
        type: 'object',
        properties: {
          appPath: {
            type: 'string',
            description:
              'App path (relative or absolute) to read theme config from style-system.config.yaml (e.g., "apps/my-app")',
          },
        },
        additionalProperties: false,
      },
    };
  }

  async execute(input: ListThemesInput): Promise<CallToolResult> {
    try {
      // Get config from app's project.json if appPath provided
      let themePath: string | undefined;
      let cssFiles: string[] | undefined;

      if (input.appPath) {
        const host = requireStyleSystemHost(this.host ?? this.configLoader?.host, 'ListThemesTool');
        const appConfig = this.configLoader
          ? (await this.configLoader.resolveProject(input.appPath)).config
          : await getAppDesignSystemConfig(input.appPath);
        themePath = appConfig.themePath
          ? await resolveStyleSystemThemePath({
              appPath: input.appPath,
              themePath: appConfig.themePath,
              workspaceRoot: this.configLoader?.workspaceRoot,
              host,
            })
          : undefined;
        const workspaceRoot =
          this.configLoader?.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(undefined, host));
        cssFiles = themePath
          ? undefined
          : appConfig.cssFiles?.map((file) => host.path.resolve(workspaceRoot, input.appPath!, file));
      }

      // Create service with resolved config
      const service = await this.serviceFactory.createService({
        themePath,
        cssFiles,
      });

      const result = await service.listThemes();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
