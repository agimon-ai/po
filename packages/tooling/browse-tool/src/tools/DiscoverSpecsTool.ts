/**
 * DiscoverSpecsTool
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Service delegation for business logic
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Implement Tool interface from ../types
 * - Use TOOL_NAME constant with snake_case (e.g., 'discover_specs')
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 * - Delegate complex logic to SpecDiscoveryService
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 * - Missing input validation
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Path } from 'effect';
import { z } from 'zod';

import type { ISpecDiscoveryService } from '../services/SpecDiscoveryService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

interface DiscoverSpecsToolInput {
  /** Absolute path to search for e2e projects */
  basePath: string;
  /** Filter by project name (e.g., 'boomlink-e2e') */
  projectName?: string;
  /** Filter specs by name pattern (supports * and ? wildcards) */
  specPattern?: string;
  /** Include metadata detection like hasArgsSchema */
  includeMetadata?: boolean;
}

export const DiscoverSpecsToolInputSchema = z.object({
  basePath: z.string().describe('Absolute path to search for e2e projects (required)'),
  projectName: z.string().optional().describe("Filter by project name (e.g., 'boomlink-e2e')"),
  specPattern: z
    .string()
    .optional()
    .describe('Filter specs by name pattern (supports * and ? wildcards, e.g., "auth*", "*.spec.ts")'),
  includeMetadata: z
    .boolean()
    .optional()
    .default(true)
    .describe('Include metadata like hasArgsSchema detection (default: true)'),
});

export class DiscoverSpecsTool implements Tool<DiscoverSpecsToolInput> {
  static readonly TOOL_NAME = 'discover_specs';

  constructor(
    private specDiscoveryService: ISpecDiscoveryService,
    private readonly paths: Pick<Path.Path, 'isAbsolute'>,
  ) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return DiscoverSpecsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: DiscoverSpecsTool.TOOL_NAME,
      description:
        'Discovers e2e projects (directories with playwright.config.ts) and their spec files. Use to find available specs before running them.',
      inputSchema: z.toJSONSchema(DiscoverSpecsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: DiscoverSpecsToolInput): Promise<CallToolResult> {
    if (!input.basePath || !this.paths.isAbsolute(input.basePath)) {
      return {
        content: [
          {
            type: 'text',
            text: 'Error: basePath must be an absolute path (e.g., /workspace/project)',
          },
        ],
        isError: true,
      };
    }

    try {
      const basePath = input.basePath;
      const includeMetadata = input.includeMetadata !== false;

      // If filtering by project or pattern, use filterSpecs
      if (input.projectName || input.specPattern) {
        const specs = await this.specDiscoveryService.filterSpecs(basePath, {
          projectName: input.projectName,
          specPattern: input.specPattern,
        });

        // Format output for filtered specs
        const output = {
          filter: {
            basePath,
            projectName: input.projectName,
            specPattern: input.specPattern,
          },
          totalSpecs: specs.length,
          specs: specs.map((spec) => ({
            name: spec.name,
            path: spec.path,
            relativePath: spec.relativePath,
            ...(includeMetadata && { hasArgsSchema: spec.hasArgsSchema }),
          })),
        };

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(output, null, 2),
            },
          ],
        };
      }

      // Otherwise, discover all projects
      const projects = await this.specDiscoveryService.discoverProjects(basePath);

      // Format output for project discovery
      const output = {
        basePath,
        totalProjects: projects.length,
        totalSpecs: projects.reduce((sum, p) => sum + p.specs.length, 0),
        projects: projects.map((project) => ({
          name: project.name,
          path: project.path,
          configPath: project.configPath,
          testDir: project.testDir,
          specCount: project.specs.length,
          specs: project.specs.map((spec) => ({
            name: spec.name,
            path: spec.path,
            relativePath: spec.relativePath,
            ...(includeMetadata && { hasArgsSchema: spec.hasArgsSchema }),
          })),
        })),
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(output, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error discovering specs: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
