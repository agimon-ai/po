import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import type { McpServerEntry } from '../../types/webMcp';
import { isProxyWrapper } from '../proxyWrapper';
import type { McpConfiguredServer, McpServerAddition, McpServerConfigResult } from './type';

const NAME = /^[A-Za-z0-9_-]{1,64}$/u;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const MAX_URL = 2048;
const MAX_COMMAND = 1024;
const MAX_VALUE = 4096;
const MAX_ARGS = 64;
const MAX_PAIRS = 64;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuse(error: string, status: 400 | 409 = 400): McpServerConfigResult<never> {
  return { ok: false, status, error };
}

function hasControl(value: string): boolean {
  return Array.from(value).some((character) => character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f);
}

/** Header values and environment values may hold anything but a line break or NUL. */
function isPlainValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_VALUE && !/[\r\n\0]/u.test(value);
}

function stringPairs(value: unknown, keyPattern: RegExp): Record<string, string> | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_PAIRS) return null;
  for (const [key, item] of entries) if (!keyPattern.test(key) || !isPlainValue(item)) return null;
  return entries.length > 0 ? (Object.fromEntries(entries) as Record<string, string>) : undefined;
}

function remoteEntry(value: JsonRecord): McpServerConfigResult<McpServerEntry> {
  const url = value.url;
  if (typeof url !== 'string' || url.length > MAX_URL) return refuse('Enter an http or https address.');
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return refuse('Enter an http or https address.');
  }
  if (protocol !== 'https:' && protocol !== 'http:') return refuse('Enter an http or https address.');
  const headers = stringPairs(value.headers, HEADER_NAME);
  if (headers === null) return refuse('Each header needs a plain name and a one-line value.');
  return { ok: true, value: { type: 'http', url, ...(headers ? { headers } : {}) } };
}

function localEntry(value: JsonRecord, trusted: boolean): McpServerConfigResult<McpServerEntry> {
  const command = typeof value.command === 'string' ? value.command.trim() : '';
  if (command === '' || command.length > MAX_COMMAND || hasControl(command)) return refuse('Enter the command to run.');
  const args = value.args ?? [];
  if (
    !Array.isArray(args) ||
    args.length > MAX_ARGS ||
    !args.every((arg): arg is string => typeof arg === 'string' && arg.length <= MAX_VALUE && !arg.includes('\0'))
  )
    return refuse('Arguments must be plain text, one per line.');
  const env = stringPairs(value.env, ENV_NAME);
  if (env === null) return refuse('Each environment variable needs a NAME and a one-line value.');
  // The dialog asks first; the hub asks again, because this entry runs as the person.
  if (!trusted) return refuse('Confirm that you trust this command before adding it.');
  return { ok: true, value: { command, args, ...(env ? { env } : {}) } };
}

/** Checks a server name and entry from the settings UI. Every field is untrusted input. */
export function parseMcpServerAddition(
  name: unknown,
  entry: unknown,
  trusted: unknown,
): McpServerConfigResult<McpServerAddition> {
  if (typeof name !== 'string' || !NAME.test(name)) return refuse('Use letters, numbers, dashes or underscores.');
  // Po strips these names on load, so the server would silently never appear.
  if (isProxyWrapper(name)) return refuse(`${name} is reserved for Po's MCP proxy. Choose another name.`);
  if (!isRecord(entry)) return refuse('Enter a server URL or a command.');
  const parsed = 'command' in entry ? localEntry(entry, trusted === true) : remoteEntry(entry);
  return parsed.ok ? { ok: true, value: { name, entry: parsed.value } } : parsed;
}

/**
 * The document with one server added, every other key kept as it was.
 * Refuses rather than replaces: a name that exists already stays as the person wrote it.
 */
export function addMcpServer(
  document: unknown,
  addition: McpServerAddition,
  fileLabel: string,
): McpServerConfigResult<JsonRecord> {
  const config = document === undefined ? {} : document;
  if (!isRecord(config)) return refuse(`${fileLabel} isn't a JSON object, so Po left it alone.`, 409);
  const servers = config.mcpServers ?? {};
  if (!isRecord(servers)) return refuse(`mcpServers in ${fileLabel} isn't an object, so Po left it alone.`, 409);
  if (Object.hasOwn(servers, addition.name))
    return refuse(`A server named ${addition.name} already exists in ${fileLabel}.`, 409);
  return { ok: true, value: { ...config, mcpServers: { ...servers, [addition.name]: addition.entry } } };
}

/** The servers a config document names, without their headers or environment. */
export function listMcpServers(document: unknown): McpConfiguredServer[] {
  const servers = isRecord(document) && isRecord(document.mcpServers) ? document.mcpServers : {};
  return Object.entries(servers)
    .filter(([name]) => !isProxyWrapper(name))
    .map(([name, definition]): McpConfiguredServer => {
      const record = isRecord(definition) ? definition : {};
      return typeof record.command === 'string'
        ? { name, kind: 'local', target: record.command }
        : { name, kind: 'remote', target: safeMcpTarget(record.url) };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * The servers a config document names, each with what the person may do to it. A definition that is not an
 * object is listed but read-only, and an edit that would move a remote server to a new URL is not offered.
 */
export function listManagedMcpServers(document: unknown): McpConfiguredServer[] {
  const servers = isRecord(document) && isRecord(document.mcpServers) ? document.mcpServers : {};
  return listMcpServers(document).map((server) => {
    const definition = servers[server.name];
    const writable = isRecord(definition);
    return {
      ...server,
      management: {
        owner: writable ? 'host' : 'read-only',
        target: server.target,
        kind: server.kind,
        canEdit: writable && (server.kind === 'local' || server.target === definition.url),
        canRemove: writable,
        ...(writable ? { revision: mcpServerRevision(definition) } : {}),
      },
    };
  });
}

/** Opaque optimistic concurrency identity, including fields never returned to the browser. */
export function mcpServerRevision(entry: unknown): string {
  return sha256(JSON.stringify(entry) ?? 'undefined');
}

/** Changes only one existing entry. Credentials and unknown saved fields stay in place. */
export function mutateMcpServer(
  document: unknown,
  name: string,
  revision: string,
  addition?: McpServerAddition,
  preserveArgs = false,
): McpServerConfigResult<JsonRecord> {
  if (isProxyWrapper(name) || !isRecord(document) || !isRecord(document.mcpServers))
    return refuse('That saved server is not writable. Refresh settings.', 409);
  const servers = document.mcpServers;
  if (!Object.hasOwn(servers, name) || !isRecord(servers[name]) || mcpServerRevision(servers[name]) !== revision)
    return refuse('That saved server changed. Refresh settings before trying again.', 409);
  const old = servers[name];
  const next = { ...servers };
  if (addition) {
    const entry = addition.entry;
    if (addition.name !== name) return refuse('A saved server name cannot be changed.');
    // OAuth credentials are keyed by name and owner, not endpoint. Never reuse them for another identity.
    if (
      ('command' in entry ? entry.command !== old.command : entry.url !== old.url || 'command' in old) ||
      ('command' in entry &&
        (!('command' in old) || (!preserveArgs && JSON.stringify(entry.args) !== JSON.stringify(old.args ?? [])))) ||
      (!('command' in entry) && old.type !== undefined && old.type !== 'http')
    )
      return refuse(
        'Changing endpoint, transport, command or arguments needs a separate credential decision. Po left the server and credentials unchanged.',
        409,
      );
    const pairs = 'command' in entry ? 'env' : 'headers';
    const values = entry[pairs as keyof typeof entry];
    next[name] = {
      ...old,
      ...entry,
      ...('command' in entry && preserveArgs && Array.isArray(old.args) ? { args: old.args } : {}),
      ...(isRecord(old[pairs]) || isRecord(values)
        ? { [pairs]: { ...(isRecord(old[pairs]) ? old[pairs] : {}), ...(isRecord(values) ? values : {}) } }
        : {}),
    };
  } else delete next[name];
  return { ok: true, value: { ...document, mcpServers: next } };
}

/** URLs can embed credentials. A read projection never returns userinfo, query or fragment. */
export function safeMcpTarget(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (url.username === '' && url.password === '' && url.search === '' && url.hash === '') return value;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}
