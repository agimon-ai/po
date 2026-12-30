import { PO_USER_MCP_CONFIG_FILE } from '@agimon-ai/po-core/mcpProjection';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { Path } from 'effect';

import { VAULT_UNAVAILABLE } from '../../constants/mcp';
import { routes } from '../../types/apiRoutes';
import type { McpHostCapabilities, McpServerScope } from '../../types/webMcp';
import { MCP_SETTINGS_FILE, type McpHostSettings } from '../mcpHostSettings';

/**
 * What the Node hub API and the edge host API share: JSON bodies and answers, the person's own config
 * paths, and the approval settings route. None of it touches a filesystem or a process, so both hosts run it.
 */
const JSON_HEADERS = { 'content-type': 'application/json' };
const MAX_BODY_BYTES = 8 * 1024;
const MAX_SERVER_NAME = 160;

export type JsonRecord = Record<string, unknown>;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function bodyOf(request: Request): Promise<JsonRecord | undefined> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Only host and repository are writable scopes. */
export function mcpScopeFromWire(value: unknown): McpServerScope | undefined {
  return value === 'host' || value === 'repository' ? value : undefined;
}

export function serverNameOf(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_SERVER_NAME &&
    !Array.from(value).some((character) => character.charCodeAt(0) <= 0x1f)
    ? value
    : undefined;
}

/**
 * The person's own MCP files under Po's home: their servers and their Po-wide preferences. The hub API writes
 * them and the saved-state reader reads them, so both take the paths from here. Undefined when the host gave no home.
 */
export function userMcpFilePaths(
  homeDirectory: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  path: Path.Path,
): { readonly config: string; readonly settings: string } | undefined {
  if (!homeDirectory) return undefined;
  const poHome = poHomeDirectory(homeDirectory, environment, path);
  return { config: path.join(poHome, PO_USER_MCP_CONFIG_FILE), settings: path.join(poHome, MCP_SETTINGS_FILE) };
}

/** `<po home>/mcp.json` for the person this hub runs as, or undefined when the host gave no home. */
export function userConfigPath(context: PoApiContext & { path: Path.Path }): string | undefined {
  return userMcpFilePaths(context.homeDirectory, context.environment, context.path)?.config;
}

function settingsPath(context: PoApiContext & { path: Path.Path }): string | undefined {
  return userMcpFilePaths(context.homeDirectory, context.environment, context.path)?.settings;
}

/** A missing vault, or a VaultError the store raised (matched by code, never by class). */
export function isVaultUnavailable(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'unavailable') return true;
  return error instanceof Error && error.message === VAULT_UNAVAILABLE;
}

/** Reads or saves the approval setting. A file that cannot be read or written is a 500, never an `off` answer. */
export async function handleSettings(
  settings: McpHostSettings,
  request: Request,
  context: PoApiContext & { path: Path.Path },
  capabilities?: McpHostCapabilities,
): Promise<Response> {
  const filePath = settingsPath(context);
  if (!filePath) return json({ error: "Po couldn't find your home directory on this hub." }, 503);
  try {
    if (request.method === routes.saveSettings.method) {
      const body = await bodyOf(request);
      if (!body || Object.keys(body).length !== 1 || typeof body.autoApproveDestructiveTools !== 'boolean')
        return json({ error: 'Send { "autoApproveDestructiveTools": true | false }.' }, 400);
      await settings.setAutoApprove(filePath, body.autoApproveDestructiveTools);
    } else {
      await settings.load(filePath);
    }
    return json({
      autoApproveDestructiveTools: settings.autoApprove(),
      ...(capabilities ? { capabilities } : {}),
    });
  } catch (error) {
    return json(
      { error: `Po couldn't use ${MCP_SETTINGS_FILE}: ${error instanceof Error ? error.message : String(error)}` },
      500,
    );
  }
}

export function validEnvironmentId(value: unknown): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value)
  );
}
