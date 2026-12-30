/**
 * List Themes Command
 *
 * DESIGN PATTERNS:
 * - Command pattern with Commander for CLI argument parsing
 * - Async/await pattern for asynchronous operations
 * - Error handling pattern with try-catch and proper exit codes
 *
 * CODING STANDARDS:
 * - Use async action handlers for asynchronous operations
 * - Provide clear option descriptions and default values
 * - Handle errors gracefully with process.exit()
 * - Log progress and errors to console
 * - Use Commander's .option() and .argument() for inputs
 *
 * AVOID:
 * - Synchronous blocking operations in action handlers
 * - Missing error handling (always use try-catch)
 * - Hardcoded values (use options or environment variables)
 * - Not exiting with appropriate exit codes on errors
 */

import { createPrint } from '../utils/print';
import { Command } from 'commander';
import { createNodeStyleSystemHost } from '../bin/nodeHost';
import { createContainer } from '../container';
import { STYLE_SYSTEM_TYPES } from '../container/types';
import { ListThemesTool } from '../tools/ListThemesTool';

interface ListThemesOptions {
  appPath?: string;
}

/**
 * List all available theme configurations from CSS files
 */
export const listThemesCommand = new Command('list-themes')
  .description('List all available theme configurations from CSS files configured in style-system.config.yaml')
  .option('-a, --app-path <path>', 'App path to read theme config from style-system.config.yaml (e.g., "apps/my-app")')
  .action(async (options: ListThemesOptions): Promise<void> => {
    const host = createNodeStyleSystemHost();
    const print = createPrint(host);
    try {
      const container = createContainer({ host });
      const tool = container.get<ListThemesTool>(STYLE_SYSTEM_TYPES.ListThemesTool);
      const result = await tool.execute({ appPath: options.appPath });

      if (result.isError) {
        const firstContent = result.content[0];
        const errorText = firstContent?.type === 'text' ? firstContent.text : 'Unknown error';
        throw new Error(errorText);
      }

      const firstContent = result.content[0];
      print.info(firstContent?.type === 'text' ? firstContent.text : '');
    } catch (error) {
      print.error('Error listing themes:', error instanceof Error ? error.message : String(error));
      host.process?.exit?.(1);
    }
  });
