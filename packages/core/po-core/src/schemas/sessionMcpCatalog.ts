import type { SessionToolDescriptor } from '../types/server/sessionToolSurface';

interface SessionMcpWrapper {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: { type: 'object'; [key: string]: unknown };
  readonly annotations?: SessionToolDescriptor['annotations'];
  readonly _meta: SessionToolDescriptor['_meta'];
}

/** Stable transport tools stay available when a conversation changes its MCP composition. */
export const SESSION_MCP_EXTRA_TOOLS: readonly SessionMcpWrapper[] = [
  {
    name: 'load_extra_tools',
    title: 'Load extra tools',
    description:
      'List Po tools and skills added or changed in this conversation after your tool list loaded, for example after a mode change. Takes {}. Empty means nothing was added or changed. Run a returned tool with use_extra_tools.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'use_extra_tools',
    title: 'Use extra tools',
    description:
      "Run a Po tool returned by load_extra_tools, in the session's host repository. Pass { name, arguments }. Check isError in the result.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact name returned by load_extra_tools, including any prefix.' },
        arguments: {
          type: 'object',
          description: "Arguments object matching that tool's input schema. Defaults to {}.",
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'session_capabilities',
    title: 'Session capabilities',
    description:
      'List every Po tool and skill this connection is granted now, with input schemas. Takes {}. This is an inventory and does not add tools to your tool list. Call it once when a tool seems missing or the session mode changed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['model'] } },
  },
];
