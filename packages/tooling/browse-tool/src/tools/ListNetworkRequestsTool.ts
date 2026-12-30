/**
 * ListNetworkRequestsTool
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

export interface ListNetworkRequestsToolInput extends PageTargetInput {
  /** Filter by resource type (e.g., 'document', 'xhr', 'fetch', 'script', 'stylesheet') */
  resourceType?: string;
  /** Filter by URL pattern (substring match) */
  urlPattern?: string;
  /** Filter by HTTP method */
  method?: string;
  /** Maximum number of requests to return */
  limit?: number;
  /** Extension mode: true starts capturing JSON response bodies under urlPattern, false stops and clears it */
  captureResponseBodies?: boolean;
  /** Largest body kept while capturing */
  maxResponseBodyBytes?: number;
  /** Extension mode: names the capture being armed, or limits a stop to the capture with this name */
  captureId?: string;
  /** Extension mode: keeps private templates of the page's own requests so they can be replayed with one number changed */
  replayable?: boolean;
}

const RESPONSE_BODY_EXTENSION_ONLY = 'Response body capture is available in extension mode only';

export const ListNetworkRequestsToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  resourceType: z
    .string()
    .optional()
    .describe('Filter by resource type (document, xhr, fetch, script, stylesheet, image, etc.)'),
  urlPattern: z.string().optional().describe('Filter by URL pattern (substring match)'),
  method: z.string().optional().describe('Filter by HTTP method (GET, POST, etc.)'),
  limit: z.number().min(1).optional().describe('Maximum number of requests to return'),
  captureResponseBodies: z
    .boolean()
    .optional()
    .describe(
      'Extension mode only. true starts capturing JSON response bodies of XHR and fetch requests under urlPattern, which must then be a path prefix such as /v3/ or an absolute URL prefix on the page origin. Arm it after the page has loaded and before the action that makes the request. false stops it and clears what it kept. A capture armed from a code-mode run also ends when that run ends, so arm it, trigger the request and read the body in the same run. Bodies are read per cap-N id with browser_get_network_request.',
    ),
  maxResponseBodyBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024)
    .optional()
    .describe('Largest body kept while capturing. Default 65536, at most 1048576'),
  captureId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/u)
    .optional()
    .describe(
      'Extension mode only. With captureResponseBodies true, names the capture (generated when left out). With false, stops the capture only if it still has this name, so a late stop cannot end a newer capture.',
    ),
  replayable: z
    .boolean()
    .optional()
    .describe(
      'Extension mode only, with captureResponseBodies true. Keeps a private template of each GET or POST request the page makes on the capture origin, so browser_replay_captured_request can fetch it again with one value changed. Captured responses then list replayFields: the name and type of each number or text in the query, form body or JSON (arrays and JSON inside a query value included) and each number in the path. Only numbers and integer text show their value; other text never does, and nothing else of the request is listed.',
    ),
});

export class ListNetworkRequestsTool extends BaseTool<ListNetworkRequestsToolInput> {
  static readonly TOOL_NAME = 'browser_list_network_requests';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly pageMonitor: IPageMonitorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ListNetworkRequestsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ListNetworkRequestsTool.TOOL_NAME,
      description:
        'Lists all network requests captured during page automation. Requires monitoring to be started first. In extension mode it can also arm bounded JSON response body capture, which lists captured responses as cap-N ids without their bodies.',
      inputSchema: z.toJSONSchema(ListNetworkRequestsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ListNetworkRequestsToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      return this.executeWithMode(
        ListNetworkRequestsTool.TOOL_NAME,
        pageEntry.id,
        input as unknown as Record<string, unknown>,
        async () => {
          if (
            input.captureResponseBodies !== undefined ||
            input.maxResponseBodyBytes !== undefined ||
            input.captureId !== undefined ||
            input.replayable !== undefined
          ) {
            return this.error(RESPONSE_BODY_EXTENSION_ONLY);
          }
          let requests = this.pageMonitor.getNetworkRequests(pageEntry.id);

          if (input.resourceType) {
            requests = requests.filter((r) => r.resourceType === input.resourceType);
          }
          if (input.urlPattern) {
            const pattern = input.urlPattern;
            requests = requests.filter((r) => r.url.includes(pattern));
          }
          if (input.method) {
            requests = requests.filter((r) => r.method === input.method);
          }
          if (input.limit) {
            requests = requests.slice(0, input.limit);
          }

          return this.successJson({
            pageId: pageEntry.id,
            requestCount: requests.length,
            requests: requests.map((r) => ({
              id: r.id,
              url: r.url,
              method: r.method,
              resourceType: r.resourceType,
              status: r.response?.status,
              statusText: r.response?.statusText,
              timing: r.response?.timing,
              timestamp: r.timestamp.toISOString(),
            })),
          });
        },
      );
    });
  }
}
