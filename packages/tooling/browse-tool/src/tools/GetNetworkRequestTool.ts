/**
 * GetNetworkRequestTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation to PageMonitorService
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with browser_ prefix
 * - Return CallToolResult with content array
 * - Handle errors with safeExecute wrapper
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageMonitorService } from '../services/PageMonitorService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface GetNetworkRequestToolInput extends PageTargetInput {
  /** The ID of the network request to retrieve */
  requestId: string;
  /** Extension mode: include the captured response body of a cap-N id */
  includeResponseBody?: boolean;
}

export const GetNetworkRequestToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  requestId: z
    .string()
    .describe('The ID of the network request to retrieve (e.g., "req-1", or "cap-1" from response capture)'),
  includeResponseBody: z
    .boolean()
    .optional()
    .describe(
      'Extension mode only, for cap-N ids armed with browser_list_network_requests captureResponseBodies. Adds responseBody: ok with the JSON text, pending, tooLarge, unsupported or unavailable. Never replays the request.',
    ),
});

export class GetNetworkRequestTool extends BaseTool<GetNetworkRequestToolInput> {
  static readonly TOOL_NAME = 'browser_get_network_request';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly pageMonitor: IPageMonitorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return GetNetworkRequestToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: GetNetworkRequestTool.TOOL_NAME,
      description:
        'Retrieves detailed information about a specific network request by ID, including headers, body, and response data.',
      inputSchema: z.toJSONSchema(GetNetworkRequestToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: GetNetworkRequestToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      return this.executeWithMode(
        GetNetworkRequestTool.TOOL_NAME,
        pageEntry.id,
        input as unknown as Record<string, unknown>,
        async () => {
          if (input.includeResponseBody === true) {
            return this.error('Response bodies are available in extension mode only');
          }
          const request = this.pageMonitor.getNetworkRequest(pageEntry.id, input.requestId);

          if (!request) {
            return this.error(`Network request "${input.requestId}" not found for page "${pageEntry.id}"`);
          }

          return this.successJson({
            id: request.id,
            url: request.url,
            method: request.method,
            resourceType: request.resourceType,
            headers: request.headers,
            postData: request.postData,
            timestamp: request.timestamp.toISOString(),
            response: request.response
              ? {
                  status: request.response.status,
                  statusText: request.response.statusText,
                  headers: request.response.headers,
                  timing: request.response.timing,
                }
              : null,
          });
        },
      );
    });
  }
}
