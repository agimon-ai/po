/**
 * Get UI Component CLI Command
 */

import { Command } from 'commander';
import { createNodeBundlerChildLauncher, createNodeStyleSystemHost } from '../bin/nodeHost';
import { createContainer } from '../container';
import { STYLE_SYSTEM_TYPES } from '../container/types';
import { getBundlerService } from '../services/BundlerService';
import { GetComponentVisualTool } from '../tools/GetComponentVisualTool';
import { log } from '../utils/log';

interface GetUiComponentOptions {
  componentName: string;
  appPath: string;
  storyName: string;
  darkMode: boolean;
  colorScheme?: string;
  width?: number;
  height?: number;
}

const LIGHT_COLOR_SCHEME = 'light';
const DARK_COLOR_SCHEME = 'dark';
const REQUESTABLE_COLOR_SCHEMES = [LIGHT_COLOR_SCHEME, DARK_COLOR_SCHEME] as const;

export const getUiComponentCommand = new Command('get-ui-component')
  .description(
    'Get a screenshot of a UI component rendered with app-specific design system configuration. Returns screenshot path and story file content.',
  )
  .requiredOption('-c, --component-name <name>', 'The name of the component to capture (e.g., "Button", "Card")')
  .requiredOption(
    '-a, --app-path <path>',
    'The app path (relative or absolute) to load design system config from (e.g., "apps/agiflow-app")',
  )
  .option('-s, --story-name <name>', 'The story name to render (e.g., "Playground", "Default")', 'Playground')
  .option('-d, --dark-mode', 'Request dark mode for automatic-theme apps')
  .option('--color-scheme <scheme>', 'Request light or dark mode for automatic-theme apps')
  .option('--width <pixels>', 'Override the configured viewport width', Number)
  .option('--height <pixels>', 'Override the configured viewport height', Number)
  .action(async (options: GetUiComponentOptions): Promise<void> => {
    const host = createNodeStyleSystemHost();
    try {
      if (
        options.colorScheme !== undefined &&
        !REQUESTABLE_COLOR_SCHEMES.includes(options.colorScheme as (typeof REQUESTABLE_COLOR_SCHEMES)[number])
      ) {
        throw new Error('--color-scheme must be light or dark');
      }
      const sessionTemp = host.process?.env.PO_SESSION_TEMP_DIR;
      const container = createContainer({
        host,
        temporaryDirectory: sessionTemp ? host.path.join(sessionTemp, 'previews') : undefined,
        bundlerFactory: (config) =>
          getBundlerService(config.bundler ?? 'vite-react', undefined, createNodeBundlerChildLauncher()),
      });
      const tool = container.get<GetComponentVisualTool>(STYLE_SYSTEM_TYPES.GetComponentVisualTool);
      const darkMode =
        options.colorScheme === DARK_COLOR_SCHEME
          ? true
          : options.colorScheme === LIGHT_COLOR_SCHEME
            ? false
            : options.darkMode || undefined;
      const result = await tool.execute({
        componentName: options.componentName,
        appPath: options.appPath,
        storyName: options.storyName,
        darkMode,
        width: options.width,
        height: options.height,
      });

      if (result.isError) {
        const firstContent = result.content[0];
        const errorText = firstContent?.type === 'text' ? firstContent.text : 'Unknown error';
        throw new Error(errorText);
      }

      const firstContent = result.content[0];
      host.process?.writeStdout?.(`${firstContent?.type === 'text' ? firstContent.text : ''}\n`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      log.error('Error:', errorMessage);
      host.process?.writeStderr?.(`${errorMessage.startsWith('Error:') ? errorMessage : `Error: ${errorMessage}`}\n`);
      host.process?.setExitCode?.(1);
    }
  });
