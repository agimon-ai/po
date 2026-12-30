/**
 * Get CSS Classes CLI Command
 */

import { createPrint } from '../utils/print';
import { Command } from 'commander';
import { createNodeStyleSystemHost } from '../bin/nodeHost';
import { createContainer } from '../container';
import { STYLE_SYSTEM_TYPES } from '../container/types';
import { GetCSSClassesTool } from '../tools/GetCSSClassesTool';

interface GetCSSClassesOptions {
  category: string;
  appPath?: string;
  themePath?: string;
}

export const getCSSClassesCommand = new Command('get-css-classes')
  .description('Extract and return all valid CSS classes from a theme CSS file')
  .option('-c, --category <category>', "Category filter: 'colors', 'typography', 'spacing', 'effects', 'all'", 'all')
  .option(
    '-a, --app-path <path>',
    'App path to read theme path from style-system.config.yaml (e.g., "apps/agiflow-app")',
  )
  .option(
    '-t, --theme-path <path>',
    'Theme CSS file path relative to workspace root (required unless appPath resolves themePath from style-system.config.yaml)',
  )
  .action(async (options: GetCSSClassesOptions): Promise<void> => {
    const host = createNodeStyleSystemHost();
    const print = createPrint(host);
    try {
      // Resolve tool from IoC container with default theme path from CLI args
      const container = createContainer({ defaultThemePath: options.themePath, host });
      const tool = container.get<GetCSSClassesTool>(STYLE_SYSTEM_TYPES.GetCSSClassesTool);
      const result = await tool.execute({
        category: options.category,
        appPath: options.appPath,
      });

      if (result.isError) {
        const firstContent = result.content[0];
        const errorText = firstContent?.type === 'text' ? firstContent.text : 'Unknown error';
        throw new Error(errorText);
      }

      const firstContent = result.content[0];
      print.info(firstContent?.type === 'text' ? firstContent.text : '');
    } catch (error) {
      print.error('Error getting CSS classes:', error instanceof Error ? error.message : String(error));
      host.process?.exit?.(1);
    }
  });
