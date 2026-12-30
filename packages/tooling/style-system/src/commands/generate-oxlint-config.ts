/**
 * Generate Oxlint Config Command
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

import { Command } from 'commander';
import { createNodeStyleSystemHost } from '../bin/nodeHost';
import { resolveStyleSystemThemePath, StyleSystemConfigLoader } from '../config';
import { TailwindCSSClassesService } from '../services/CssClasses/TailwindCSSClassesService';
import { DEFAULT_STYLE_SYSTEM_CONFIG } from '../services/CssClasses/types';
import { generateRestrictedClassesConfig } from '../utils/OxlintPatternGenerator';
import { createPrint } from '../utils/print';

interface GenerateOxlintConfigOptions {
  appPath?: string;
  themePath?: string;
  output?: string;
}

/**
 * Generate oxlint no-restricted-classes config from theme CSS design tokens
 */
export const generateOxlintConfigCommand = new Command('generate-oxlint-config')
  .description('Generate oxlint no-restricted-classes config from theme CSS design tokens')
  .option('-a, --app-path <path>', 'App path to read theme path from its style-system.config.yaml')
  .option('-t, --theme-path <path>', 'Theme CSS file path relative to workspace root')
  .option('-o, --output <path>', 'Output file path (defaults to stdout)')
  .action(async (options: GenerateOxlintConfigOptions): Promise<void> => {
    const host = createNodeStyleSystemHost();
    const print = createPrint(host);
    try {
      // Matches the resolution order used by get-css-classes: the app's configured
      // themePath wins, with --theme-path as the fallback.
      const configuredThemePath = options.appPath
        ? (await new StyleSystemConfigLoader(undefined, undefined, host).resolveProject(options.appPath)).config
            .themePath
        : undefined;
      const themePath = configuredThemePath ?? options.themePath;

      if (!themePath) {
        throw new Error(
          'No theme CSS path resolved. Pass --theme-path, or pass --app-path for an app that configures themePath.',
        );
      }

      const resolvedThemePath = await resolveStyleSystemThemePath({
        appPath: options.appPath ?? null,
        themePath,
        host,
      });
      const service = new TailwindCSSClassesService(DEFAULT_STYLE_SYSTEM_CONFIG, host);
      const cssResult = await service.extractClasses('colors', resolvedThemePath);
      const config = generateRestrictedClassesConfig(cssResult);
      const jsonOutput = JSON.stringify(config, null, 2);

      if (options.output) {
        const outputPath = host.path.resolve(options.output);
        await host.fs.writeFile(outputPath, `${jsonOutput}\n`, 'utf-8');
        print.success(`Config written to ${outputPath}`);
      } else {
        print.info(jsonOutput);
      }
    } catch (error) {
      print.error('Error generating oxlint config:', error instanceof Error ? error.message : String(error));
      host.process?.exit?.(1);
    }
  });
