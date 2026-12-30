/**
 * MCP Serve Command
 *
 * DESIGN PATTERNS:
 * - Command pattern with Commander for CLI argument parsing
 * - Transport abstraction pattern for modern stdio and HTTP
 * - Factory pattern for creating transport handlers
 * - Graceful shutdown pattern with signal handling
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Implement proper error handling with try-catch blocks
 * - Handle process signals for graceful shutdown
 * - Provide clear CLI options and help messages
 *
 * AVOID:
 * - Hardcoded configuration values (use CLI options or environment variables)
 * - Missing error handling for transport startup
 * - Not cleaning up resources on shutdown
 */

import { Command } from 'commander';
import { z } from 'zod';
import { createNodeStyleSystemHost } from '../bin/nodeHost';
import { createContainer } from '../container';
import { STYLE_SYSTEM_CLI_NAME } from '../metadata';
import { createServer } from '../server';
import { type BaseBundlerService, getBundlerServiceFromConfig } from '../services';
import { requireStyleSystemProcess, type StyleSystemHost } from '../services/host';
import { HttpTransportHandler } from '../transports/http';
import { StdioTransportHandler } from '../transports/stdio';

interface TransportHandler {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Start MCP server with given transport handler
 */
async function startServer(handler: TransportHandler, bundlerService: BaseBundlerService, host: StyleSystemHost) {
  await handler.start();
  const hostProcess = requireStyleSystemProcess(host, 'mcpServeCommand');

  // Handle graceful shutdown
  const shutdown = async (signal: string) => {
    console.error(`\nReceived ${signal}, shutting down gracefully...`);
    try {
      // Cleanup bundler dev server if it's running
      if (bundlerService.isServerRunning()) {
        console.error('Stopping bundler dev server...');
        await bundlerService.cleanup();
      }
      await handler.stop();
      hostProcess.exit?.(0);
    } catch (error) {
      console.error('Error during shutdown:', error);
      hostProcess.exit?.(1);
    }
  };

  hostProcess.onSignal?.('SIGINT', () => void shutdown('SIGINT'));
  hostProcess.onSignal?.('SIGTERM', () => void shutdown('SIGTERM'));
}

/**
 * MCP Serve command
 *
 * Note: Design system configuration is now app-specific and read from each app's project.json.
 * No global theme configuration is needed at the server level.
 */
export const mcpServeCommand = new Command('mcp-serve')
  .description('Start MCP server with specified transport')
  .option('-t, --type <type>', 'Transport type: stdio or http', 'stdio')
  .option('-p, --port <port>', 'HTTP port (required for HTTP)')
  .option('--host <host>', 'HTTP bind host', 'localhost')
  .option(
    '--theme-path <path>',
    'Theme CSS file path relative to workspace root for get-css-classes when app config does not define style-system.themePath',
  )
  .option('--dev', 'Start Vite dev server for component hot reload and caching')
  .option('--app-path <path>', 'App path for dev server (e.g., apps/agiflow-app)')
  .action(async (options: unknown) => {
    const host = createNodeStyleSystemHost();
    try {
      const parsed = z
        .object({
          type: z.enum(['stdio', 'http']),
          port: z.coerce.number().int().min(0).max(65535).optional(),
          host: z.string().min(1),
          themePath: z.string().optional(),
          dev: z.boolean().optional(),
          appPath: z.string().optional(),
        })
        .parse(options);
      const transportType = parsed.type;

      // Get bundler service from config (supports custom bundler via style-system.config.yaml)
      const bundlerService = await getBundlerServiceFromConfig();

      // Start dev server if --dev flag is enabled
      if (parsed.dev) {
        if (!parsed.appPath) {
          console.error('Error: --app-path is required when using --dev flag');
          console.error(`Example: ${STYLE_SYSTEM_CLI_NAME} mcp-serve --dev --app-path apps/agiflow-app`);
          host.process?.exit?.(1);
          return;
        }

        const { url, port } = await bundlerService.startDevServer(parsed.appPath);
        console.error(`Dev server started at ${url} (port: ${port})`);
      }

      if (transportType === 'stdio') {
        const sessionTemp = host.process?.env.PO_SESSION_TEMP_DIR;
        const container = createContainer({
          host,
          defaultThemePath: parsed.themePath,
          temporaryDirectory: sessionTemp ? host.path.join(sessionTemp, 'previews') : undefined,
        });
        const handler = new StdioTransportHandler(() => createServer(container), host);
        await startServer(handler, bundlerService, host);
      } else if (transportType === 'http' && parsed.port !== undefined) {
        const container = createContainer({ defaultThemePath: parsed.themePath, host });
        await startServer(
          new HttpTransportHandler(() => createServer(container), parsed.port, parsed.host, host),
          bundlerService,
          host,
        );
      } else {
        console.error('HTTP requires --port');
        host.process?.exit?.(1);
      }
    } catch (error) {
      console.error('Failed to start MCP server:', error);
      host.process?.exit?.(1);
    }
  });
