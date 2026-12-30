import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type {
  PoMcpService,
  PoMcpRegistration,
  PoMcpRegistrationInput as Registration,
} from '@agimon-ai/po-session/mcpOutbound';
import { Value } from 'typebox/value';

import {
  McpSessionServerRegistration,
  McpTestServerInput,
  McpTestServerParameters,
  PoMcpRegistrationInput,
} from '../../schemas/mcpTestServer';
import type { PoMcpLocalServersService } from '../../types/localServers';
import type { PoMcpSessionServersService } from '../../types/sessionServers';
import type { McpSession } from '../mcpSession';
import type { SessionServerEntry, SessionServerResult } from './type';

export const PO_MCP_LOCAL_SERVERS_SERVICE = 'po/mcp-local-servers';
export const PO_MCP_SESSION_SERVERS_SERVICE = 'po/mcp-session-servers';

/** Attach and detach session-owned development MCP servers; never a model-visible management API. */
export const PO_MCP_LOCAL_SERVERS_CONTRACT = defineServiceContract<PoMcpLocalServersService>()('po/mcp-local-servers', {
  scope: 'session',
  description: 'Attach or detach session-owned local development MCP servers by URL.',
});
/** Register and deregister memory-only MCP servers for one session. */
export const PO_MCP_SESSION_SERVERS_CONTRACT = defineServiceContract<PoMcpSessionServersService>()(
  'po/mcp-session-servers',
  {
    scope: 'session',
    description: 'Register or deregister session-scoped MCP servers with memory-only credentials.',
  },
);

const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const URL_LIMIT = 512;

/**
 * Help test servers persist their arguments in a durable approval, so secrets may only appear as `${VAR}` references.
 * Returns the input plus each secret field and the variable it reads. Throws on a smuggled or missing secret.
 */
function checkTestServer(input: unknown, environment: Readonly<Record<string, string | undefined>>) {
  if (!Value.Check(McpTestServerInput, input)) throw new Error('Invalid session-only MCP server configuration.');
  if (input.url.includes('${'))
    throw new Error('MCP test server URLs cannot contain ${...} references. Put secrets in headers as ${VAR}.');
  const references: { field: string; variable: string }[] = [];
  const reference = (field: string, value: string) => {
    const variable = ENV_REFERENCE.exec(value)?.[1];
    if (!variable) throw new Error(`${field} must be exactly one \${VAR_NAME} reference; literal secrets are refused.`);
    references.push({ field, variable });
  };
  for (const [header, value] of Object.entries(input.headers ?? {})) reference(`Header ${header}`, value);
  if (input.oauth?.clientSecret !== undefined) reference('oauth.clientSecret', input.oauth.clientSecret);
  for (const { variable } of references)
    if (!Object.hasOwn(environment, variable) || !environment[variable])
      throw new Error(`Environment variable ${variable} is not set in the admitted session environment.`);
  return { input, references };
}

/** Owns the overlay separately from McpSession's reload lifetime. */
export function createSessionServers(options: {
  session: McpSession;
  entries: Map<string, SessionServerEntry>;
  environment: Readonly<Record<string, string | undefined>>;
  /** afterConnect: the connect just registered tools, so the host may still be applying that selection. */
  assertAdmitted(sessionId: string | undefined, signal?: AbortSignal, afterConnect?: boolean): AbortSignal;
  assertLocalAdmitted?(signal?: AbortSignal, afterConnect?: boolean): AbortSignal;
  invoke?(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PoHeadlessToolResult>;
}) {
  let retired = false;
  let proxy: typeof import('@agimon-ai/po-mcp-proxy') | undefined;
  let lifetime = new AbortController();
  const assertLive = () => {
    if (retired) throw new Error('The MCP provider has been retired.');
  };
  const localNames = new Map<string, SessionServerEntry>();
  const registeredNames = new Map<string, SessionServerEntry>();
  const removals = new Map<string, { entry: SessionServerEntry | undefined; promise: Promise<void> }>();
  const forget = (name: string): Promise<void> => {
    const pending = removals.get(name);
    if (pending) return pending.promise;
    const entry = options.entries.get(name);
    if (entry) delete entry.apiKey;
    options.entries.delete(name);
    localNames.delete(name);
    registeredNames.delete(name);
    // Reserve the name until teardown settles, but never replay it during reload.
    const removal = options.session.removeSessionServer(name).finally(async () => {
      try {
        await entry?.tokenStore.clear(name);
      } finally {
        removals.delete(name);
      }
    });
    removals.set(name, { entry, promise: removal });
    return removal;
  };
  const result = (name: string): SessionServerResult => {
    const view = options.session.getServers().find((server) => server.name === name);
    return { name, status: view?.state ?? 'not-connected', tools: view?.tools.map((tool) => tool.toolName) ?? [] };
  };
  const list = async (sessionId: string | undefined, signal?: AbortSignal) => {
    options.assertAdmitted(sessionId, signal);
    return [...options.entries.keys()].map(result);
  };
  const remove = async (name: unknown, sessionId: string | undefined, signal?: AbortSignal) => {
    options.assertAdmitted(sessionId, signal);
    if (typeof name !== 'string' || (!options.entries.has(name) && !removals.has(name)))
      throw new Error('Unknown session-only MCP server.');
    await forget(name);
    return { name, status: 'removed', tools: [] } satisfies SessionServerResult;
  };
  const add = async (
    input: unknown,
    sessionId: string | undefined,
    signal?: AbortSignal,
    admit = (sessionId: string | undefined, signal?: AbortSignal, afterConnect?: boolean) =>
      options.assertAdmitted(sessionId, signal, afterConnect),
    localOnly = false,
    apiKey?: SessionServerEntry['apiKey'],
    owner?: 'local' | 'registered',
  ) => {
    assertLive();
    const executionSignal = AbortSignal.any([admit(sessionId, signal), lifetime.signal]);
    // A cold import can outlive selection or teardown. Recheck ownership before reserving a name.
    if (!proxy) {
      proxy = await import('@agimon-ai/po-mcp-proxy');
      executionSignal.throwIfAborted();
      admit(sessionId, executionSignal);
    }
    const { MemoryTokenStore, parseMcpConfig } = proxy;
    if (!Value.Check(McpTestServerInput, input)) throw new Error('Invalid session-only MCP server configuration.');
    if (['__proto__', 'constructor', 'prototype'].includes(input.name)) throw new Error('Reserved MCP server name.');
    if (options.entries.has(input.name) || removals.has(input.name) || options.session.hasConfiguredServer(input.name))
      throw new Error(`MCP server name is already in use: ${input.name}`);
    const { name, ...server } = input;
    const config = parseMcpConfig(
      { mcpServers: { [name]: { ...server, type: input.type ?? 'http', ...(apiKey ? { auth: apiKey.auth } : {}) } } },
      { ...options.environment },
    ).mcpServers[name];
    if (!config || (config.transport !== 'http' && config.transport !== 'sse'))
      throw new Error('Invalid session-only MCP server configuration.');
    const url = new URL(config.config.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('MCP test servers require an HTTP(S) URL without userinfo.');
    // Local stacks must fail on an auth challenge, never start an unattended OAuth flow.
    if (localOnly) config.config.oauth = false;
    const entry: SessionServerEntry = {
      config,
      tokenStore: new MemoryTokenStore(),
      ...(localOnly ? { localOnly: true } : {}),
      ...(apiKey ? { apiKey } : {}),
    };
    options.entries.set(name, entry);
    if (owner === 'local') localNames.set(name, entry);
    if (owner === 'registered') registeredNames.set(name, entry);
    try {
      await options.session.connectSessionServer(name, entry, executionSignal);
      admit(sessionId, executionSignal, true);
      if (options.entries.get(name) !== entry) throw new Error('This MCP session connection has been retired.');
      executionSignal.throwIfAborted();
      return { entry, snapshot: result(name) };
    } catch (error) {
      if (options.entries.get(name) === entry) {
        await forget(name);
      }
      throw error;
    }
  };
  /** One human policy shared by `mcpTest.add` and `mcp_test_server` add; replay rechecks in `addTestServer`. */
  const unwrap = (value: unknown) =>
    value && typeof value === 'object' && 'action' in value ? (value as { server?: unknown }).server : value;
  const addApproval = (tool: boolean): PoApprovalPolicy => ({
    requirement: 'human',
    conflictKey: (input) => {
      const server = unwrap(input);
      return `mcp-test:add:${server && typeof server === 'object' ? String((server as { name?: unknown }).name) : ''}`;
    },
    ...(tool
      ? {
          applies: (input: unknown) =>
            !!input && typeof input === 'object' && (input as { action?: unknown }).action === 'add',
        }
      : {}),
    resolve(args) {
      checkTestServer(unwrap(args[0]), options.environment);
      return [args[0]];
    },
    describe(value) {
      const { input, references } = checkTestServer(unwrap(value), options.environment);
      const url = input.url.length > URL_LIMIT ? `${input.url.slice(0, URL_LIMIT)}...` : input.url;
      return {
        source: 'MCP',
        title: `Connect test MCP server ${input.name}`,
        summary: 'Session-only; removable via mcpTest.remove',
        details: [
          { label: 'URL', value: url },
          { label: 'Transport', value: input.type ?? 'http' },
          ...references.map(({ field, variable }) => ({ label: 'Secret', value: `${field} <- ${variable}` })),
          ...(input.oauth?.clientName ? [{ label: 'OAuth client name', value: input.oauth.clientName }] : []),
          ...(input.oauth?.scope ? [{ label: 'OAuth scope', value: input.oauth.scope }] : []),
        ],
      };
    },
  });
  const addTestServer = async (server: unknown, sessionId: string | undefined, signal?: AbortSignal) => {
    // Approved replay: the environment may have changed since the person approved, so fail closed.
    const { input } = checkTestServer(server, options.environment);
    // parseMcpConfig interpolates headers but not oauth.clientSecret, so resolve that reference here, in memory only.
    const secret = input.oauth?.clientSecret && ENV_REFERENCE.exec(input.oauth.clientSecret)?.[1];
    const resolved = secret
      ? { ...input, oauth: { ...input.oauth, clientSecret: options.environment[secret] } }
      : input;
    return (await add(resolved, sessionId, signal)).snapshot;
  };
  const namespace: PoCodemodeNamespace = {
    name: 'mcpTest',
    access: { effect: 'session', members: { list: { effect: 'read' }, add: { effect: 'write' } } },
    guide: 'help-how-to-mcp',
    summary:
      "Help-only, session-only URL MCP servers. add needs a person's approval; secrets only as ${ENV_VAR} header or clientSecret references.",
    declarations: `interface McpTestServer { name: string; url: string; type?: 'http' | 'sse'; headers?: Record<string, string>; oauth?: { clientId?: string; clientSecret?: string; scope?: string; clientName?: string } }
interface McpTestResult { name: string; status: 'not-connected' | 'connecting' | 'connected' | 'degraded' | 'needs-auth' | 'failed' | 'closed' | 'disabled'; tools: string[] }
interface McpTestRemoval { name: string; status: 'removed'; tools: [] }
declare const mcpTest: {
  add(server: McpTestServer): Promise<McpTestResult>;
  remove(name: string): Promise<McpTestRemoval>;
  list(): Promise<McpTestResult[]>;
};`,
    approval: { add: addApproval(false) },
    bind: (run) => {
      // Checked per call so a child exec that never touches mcpTest still binds.
      const main = () => {
        if (run.caller !== 'main') throw new Error('mcpTest needs the main agent.');
      };
      return {
        add: async (server: unknown) => (main(), addTestServer(server, run.sessionId, run.signal)),
        remove: async (name: unknown) => (main(), remove(name, run.sessionId, run.signal)),
        list: async () => (main(), list(run.sessionId, run.signal)),
      };
    },
  };
  // web-plugin-tool-renderers: ignore mcp_test_server, headless-only Help management
  const tool = {
    name: 'mcp_test_server',
    label: 'Test MCP server',
    description:
      'With permission, add, remove or list session-only URL MCP test servers. OAuth sign-in appears in the MCP panel. Credentials stay in memory.',
    parameters: McpTestServerParameters,
    when: PO_HELP_WHEN,
    mainAgentOnly: true,
    approval: addApproval(true),
    async execute(_id, parameters, signal, onUpdate, execution) {
      if (!Value.Check(McpTestServerParameters, parameters)) throw new Error('Invalid MCP test-server operation.');
      options.assertAdmitted(execution?.sessionId, signal);
      if (parameters.action === 'add')
        onUpdate?.({
          content: [{ type: 'text', text: 'Connecting. If sign-in is needed, open the MCP servers panel.' }],
        });
      const value =
        parameters.action === 'add'
          ? await addTestServer(parameters.server, execution?.sessionId, signal)
          : parameters.action === 'remove'
            ? await remove(parameters.name, execution?.sessionId, signal)
            : await list(execution?.sessionId, signal);
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    },
  } satisfies PoHeadlessTool<typeof McpTestServerParameters>;
  const assertLocal = (_sessionId: string | undefined, signal?: AbortSignal, afterConnect?: boolean) => {
    assertLive();
    if (!options.assertLocalAdmitted) throw new Error('Local MCP attachments are unavailable.');
    return options.assertLocalAdmitted(signal, afterConnect);
  };
  const localServers: PoMcpLocalServersService = {
    async attach(input, signal) {
      assertLocal(undefined, signal);
      if (
        !input ||
        typeof input !== 'object' ||
        Object.keys(input).some((key) => key !== 'name' && key !== 'url') ||
        typeof input.url !== 'string'
      )
        throw new Error('Local attachments accept only name and url, without credentials.');
      const url = new URL(input.url);
      if (
        url.protocol !== 'http:' ||
        !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
        !url.port ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new Error(
          'Local MCP attachments require an HTTP loopback URL with an explicit port and no userinfo or fragment.',
        );
      return (
        await add(
          { name: input.name, url: url.href, type: 'http' },
          undefined,
          signal,
          assertLocal,
          true,
          undefined,
          'local',
        )
      ).snapshot;
    },
    async detach(name) {
      assertLocal(undefined);
      if (!localNames.has(name) || localNames.get(name) !== options.entries.get(name))
        throw new Error('Unknown local MCP attachment.');
      await forget(name);
      localNames.delete(name);
    },
  };
  const register = async (input: unknown, signal?: AbortSignal, legacy = false): Promise<PoMcpRegistration> => {
    assertLocal(undefined, signal);
    if (legacy && !Value.Check(McpSessionServerRegistration, input))
      throw new Error('Invalid MCP API-key registration.');
    if (!Value.Check(PoMcpRegistrationInput, input)) throw new Error('Invalid MCP session registration.');
    const registration = input as Registration;
    const { apiKey, name } = registration;
    const url = new URL(registration.url);
    const loopback =
      url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) && !!url.port;
    if (
      registration.url.includes('${') ||
      url.username ||
      url.password ||
      url.hash ||
      (apiKey ? url.protocol !== 'https:' && !loopback : !loopback)
    )
      throw new Error(
        'MCP registrations require HTTP loopback with an explicit port, or HTTPS with an API key, without userinfo or fragment.',
      );
    let credential: SessionServerEntry['apiKey'];
    if (apiKey) {
      if (
        apiKey.mode === 'header' &&
        /^(?:authorization|host|cookie|set-cookie|connection|keep-alive|te|trailer|upgrade|transfer-encoding|content-length|accept|origin|referer|forwarded|x-forwarded-.*|proxy-.*|sec-.*|mcp-session-id)$/i.test(
          apiKey.name,
        )
      )
        throw new Error('Invalid MCP API-key header.');
      const value =
        'value' in apiKey
          ? apiKey.value
          : Object.hasOwn(options.environment, apiKey.environmentVariable)
            ? options.environment[apiKey.environmentVariable]
            : undefined;
      if (!value || !/^[\x21-\x7e\x80-\xff]{1,8192}$/.test(value))
        throw new Error('MCP API-key credential is unavailable.');
      const auth =
        apiKey.mode === 'bearer'
          ? { type: 'api-key' as const, mode: 'bearer' as const }
          : { type: 'api-key' as const, mode: 'header' as const, name: apiKey.name };
      credential = { auth, value };
    }
    const { entry } = await add(
      { name, url: url.href, type: registration.type },
      undefined,
      signal,
      assertLocal,
      !apiKey,
      credential,
      legacy ? 'registered' : undefined,
    );
    const owns = () => !retired && options.entries.get(name) === entry;
    let disposal: Promise<void> | undefined;
    return Object.freeze({
      name,
      snapshot: () => (owns() ? result(name) : { name, status: 'removed', tools: [] }),
      async invoke(tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
        const executionSignal = AbortSignal.any([assertLocal(undefined, signal), lifetime.signal]);
        if (!owns()) throw new Error('This MCP session connection has been retired.');
        if (typeof tool !== 'string' || !options.invoke) throw new Error('MCP tool invocation is unavailable.');
        const value = await options.invoke(name, tool, args, executionSignal);
        executionSignal.throwIfAborted();
        if (!owns()) throw new Error('This MCP session connection has been retired.');
        return value;
      },
      dispose() {
        delete entry.apiKey;
        const pending = removals.get(name);
        disposal ??= owns() ? forget(name) : pending?.entry === entry ? pending.promise : entry.tokenStore.clear(name);
        return disposal;
      },
    });
  };
  const mcp: PoMcpService = { register: (input, signal) => register(input, signal) };
  const sessionServers: PoMcpSessionServersService = {
    async register(input, signal) {
      const handle = await register(input, signal, true);
      return handle.snapshot();
    },
    async deregister(name) {
      // Cleanup is allowed after cancellation or a selection change, never a new connection.
      if (!registeredNames.has(name) || registeredNames.get(name) !== options.entries.get(name))
        throw new Error('Unknown MCP API-key registration.');
      await forget(name);
    },
  };
  const clear = () => {
    lifetime.abort();
    lifetime = new AbortController();
    for (const entry of options.entries.values()) {
      delete entry.apiKey;
      if (proxy) entry.tokenStore = new proxy.MemoryTokenStore();
    }
    options.entries.clear();
    localNames.clear();
    registeredNames.clear();
  };
  return {
    tool,
    namespace,
    localServers,
    sessionServers,
    mcp,
    clear,
    async settleRemovals() {
      const results = await Promise.allSettled([...removals.values()].map(({ promise }) => promise));
      const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      if (errors.length) throw new AggregateError(errors, 'MCP registration cleanup failed.');
    },
    retire() {
      retired = true;
      clear();
    },
  };
}
