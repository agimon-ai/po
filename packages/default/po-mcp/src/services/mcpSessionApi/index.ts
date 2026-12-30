import type { ContextToolWarning } from '@agimon-ai/po-core/contextApi';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Effect, Exit } from 'effect';

import { McpSecretSupplyError } from '../../dataTypes/mcpSecretsErrors';
import {
  MCP_SESSION_SECRETS_API_PATH,
  MCP_SESSION_TOOL_API_PATH,
  MCP_SESSION_TOOL_NAME_QUERY,
  MCP_SESSION_TOOL_SERVER_QUERY,
  type McpSessionServerList,
  type McpSessionToolDetail,
  type McpSessionSignIn,
  type McpSupplySecretResult,
} from '../../types/webMcp';
import type { CatalogTool } from '../mcpCatalog';
import { mcpFailureKind } from '../mcpFailure';
import { type McpRunner, resolveMcpRunner } from '../mcpRunner';
import { type CountTokens, mcpToolTokens } from '../mcpToolCost';

const JSON_HEADERS = { 'content-type': 'application/json' };
const MAX_SECRET_BODY_BYTES = 8 * 1024;
const INVENTORY_WAIT_MS = 5_000;
const INVENTORY_CHECK_MS = 100;

/** The route can mount before the host publishes its applied selection. An empty snapshot is ready. */
type InventoryReader = (initial: boolean) => McpSessionServerList | undefined;
async function readInventory(list: InventoryReader, signal: AbortSignal, runner?: McpRunner) {
  const invocation = resolveMcpRunner(runner);
  let initial = true;
  const deadline = Date.now() + INVENTORY_WAIT_MS;
  while (!signal.aborted) {
    const snapshot = list(initial);
    initial = false;
    if (snapshot || Date.now() >= deadline) return snapshot;
    const exit = await invocation.runExit(Effect.sleep(INVENTORY_CHECK_MS), { signal });
    if (!Exit.isSuccess(exit)) return undefined;
  }
  return undefined;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export interface McpSessionApiSource {
  previewSignIn?(server: string): Promise<McpSessionSignIn | undefined>;
  unauthorize?(server: string, confirmation: string): Promise<void>;
  /** The permitted tools available in this session right now. */
  activeToolDefinitions(): readonly CatalogTool[];
  getToolWarnings?(): Readonly<Record<string, readonly ContextToolWarning[]>>;
  /** Stores a secret the session reported missing and reconnects its server. */
  supplySecret?(serverName: string, name: string, value: string): Promise<void>;
}

/**
 * `POST /secrets`: the one way a missing `${vault:NAME}` reaches the vault from a session.
 * The body is read here and handed to the session; it is never logged or echoed.
 */
async function handleSupplySecret(
  source: McpSessionApiSource,
  request: Request,
  onNotice?: (message: string) => void,
): Promise<Response> {
  if (!source.supplySecret) return json({ error: 'Not found.' }, 404);
  const text = await request.text();
  if (text.length > MAX_SECRET_BODY_BYTES) return json({ error: 'The secret is too large.' }, 400);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'Send the server, the secret name and its value.' }, 400);
  }
  const record =
    typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const { server, name, value } = record;
  if (typeof server !== 'string' || typeof name !== 'string' || typeof value !== 'string')
    return json({ error: 'Send the server, the secret name and its value.' }, 400);
  try {
    await source.supplySecret(server, name, value);
  } catch (error) {
    if (error instanceof McpSecretSupplyError) return json({ error: error.message }, error.status);
    onNotice?.(`MCP secret save failed: ${mcpFailureKind(error)}.`);
    return json({ error: 'Po could not save that secret.' }, 500);
  }
  const result: McpSupplySecretResult = { server, name };
  return json(result);
}

/**
 * This package's session mount, `mcp-session`: one reachable tool's description and schema.
 *
 * Read-only and bounded to available tools, so a page can inspect what the agent may
 * call without the status line carrying every schema.
 */
export function createMcpSessionApi(
  source: McpSessionApiSource,
  countTokens: () => Promise<CountTokens>,
  list?: InventoryReader,
  runner?: McpRunner,
): PoApi {
  return {
    basePath: 'mcp-session',
    start(context) {
      const onNotice = (message: string) => context?.onNotice?.(message);
      return {
        async fetch(request) {
          const url = new URL(request.url);
          if (request.method === 'GET' && url.pathname === '/servers' && list) {
            const snapshot = await readInventory(list, request.signal, runner);
            if (!snapshot) return json({ error: 'Session unavailable.' }, 503);
            const { enabled, environmentId, environmentLabel } = snapshot;
            const servers = snapshot.servers.map(({ name, state, oauthEligible, tools }) => ({
              name,
              state,
              oauthEligible,
              tools: tools?.map(({ name, piName, tokens }) => ({ name, piName, tokens })),
            }));
            return Response.json(
              { enabled, environmentId, environmentLabel, servers },
              { headers: { 'cache-control': 'no-store' } },
            );
          }
          if (request.method === 'POST' && url.pathname === '/sign-in/remove' && source.unauthorize) {
            const text = await request.text();
            if (text.length > MAX_SECRET_BODY_BYTES) return json({ error: 'Invalid review.' }, 400);
            let body: unknown;
            try {
              body = JSON.parse(text);
            } catch {
              return json({ error: 'Invalid review.' }, 400);
            }
            if (
              !body ||
              typeof body !== 'object' ||
              !('server' in body) ||
              typeof body.server !== 'string' ||
              !body.server ||
              body.server.length > 160 ||
              !('confirmation' in body) ||
              typeof body.confirmation !== 'string' ||
              !/^[a-f0-9]{64}$/u.test(body.confirmation)
            )
              return json({ error: 'Invalid review.' }, 400);
            try {
              await source.unauthorize(body.server, body.confirmation);
              return json({ removed: true }, 200);
            } catch (error) {
              onNotice(`MCP sign-in removal failed: ${mcpFailureKind(error)}.`);
              return json({ error: 'Sign-in removal could not be confirmed. Check the current sign-in.' }, 409);
            }
          }
          if (request.method === 'GET' && url.pathname === '/sign-in') {
            const server = url.searchParams.get('server');
            if (!server || server.length > 160 || url.searchParams.has('environmentId'))
              return json({ error: 'Expected a server name only.' }, 400);
            try {
              const preview = await source.previewSignIn?.(server);
              return preview ? json(preview, 200) : json({ error: 'Not found.' }, 404);
            } catch (error) {
              onNotice(`MCP sign-in preview failed: ${mcpFailureKind(error)}.`);
              return json({ error: 'MCP sign-in unavailable.' }, 409);
            }
          }
          if (request.method === 'POST' && url.pathname === MCP_SESSION_SECRETS_API_PATH)
            return await handleSupplySecret(source, request, onNotice);
          if (request.method !== 'GET' || url.pathname !== MCP_SESSION_TOOL_API_PATH)
            return json({ error: 'Not found.' }, 404);
          const server = url.searchParams.get(MCP_SESSION_TOOL_SERVER_QUERY) ?? '';
          const name = url.searchParams.get(MCP_SESSION_TOOL_NAME_QUERY) ?? '';
          if (!server || !name) return json({ error: 'A tool is named by its server and tool name.' }, 400);
          const tool = source
            .activeToolDefinitions()
            .find((candidate) => candidate.serverName === server && candidate.toolName === name);
          if (!tool) return json({ error: `MCP tool ${server}/${name} is not available in this session.` }, 404);
          const warnings = source.getToolWarnings?.()[tool.piName];
          const detail: McpSessionToolDetail = {
            server,
            tool: name,
            piName: tool.piName,
            ...(warnings?.length ? { warnings } : {}),
            ...(tool.description === undefined ? {} : { description: tool.description }),
            inputSchema: tool.inputSchema,
            ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
            tokens: mcpToolTokens(tool, await countTokens()),
          };
          return json(detail);
        },
        // Nothing outlives a request here.
        close: () => undefined,
      };
    },
  };
}
