import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createMcpApprovalState, type McpApprovalState } from '../../../src/services/mcpApproval';
import type { CatalogTool } from '../../../src/services/mcpCatalog';
import {
  createMcpNamespace,
  mcpCatalogSummary,
  mcpCatalogText,
  mcpToolsCoveredByNamespace,
} from '../../../src/services/mcpNamespace';
import type { McpDirectTool, McpSessionToolsService } from '../../../src/services/mcpSessionTools';

function tool(
  serverName = 'github',
  toolName = 'search_issues',
  inputSchema: Record<string, unknown> = { type: 'object' },
): CatalogTool {
  return { serverName, toolName, piName: `${serverName}_${toolName}`, inputSchema };
}

function fixture(initial: CatalogTool[] = [tool()], approval?: McpApprovalState) {
  let definitions = initial;
  let revision = 1;
  const listeners = new Set<() => void>();
  const execute = vi.fn<McpDirectTool['execute']>().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  const snapshot = vi.fn(() => definitions);
  const project = vi.fn(() =>
    definitions.map((definition) => ({
      name: definition.piName,
      description: 'Fixture tool',
      parameters: Type.Object({}),
      execute,
    })),
  );
  const service = {
    generation: 'fixture',
    approval,
    snapshot,
    project,
    runtimeRevision: () => revision,
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: () => listeners.clear(),
  } as unknown as McpSessionToolsService;
  const controller = new AbortController();
  const run: PoCodemodeRun = { sessionId: 'session', signal: controller.signal, onDispose: vi.fn() };
  const namespace = createMcpNamespace(service, 'session');
  return {
    namespace,
    run,
    controller,
    service,
    snapshot,
    project,
    execute,
    change(next: CatalogTool[], replaceRuntime = false) {
      definitions = next;
      if (replaceRuntime) revision++;
      for (const listener of listeners) listener();
    },
  };
}

type Members = Record<string, Record<string, (args?: unknown) => Promise<unknown>>> & {
  call(server: string, tool: string, args?: unknown): Promise<unknown>;
};
function bind(current: ReturnType<typeof fixture>) {
  return current.namespace.bind(current.run) as Members;
}

it('includes session tools alongside configured servers until removed', async () => {
  const current = fixture([]);
  const discoverServer = vi.fn();
  const namespace = createMcpNamespace(current.service, 'session', undefined, {
    availableServers: () => ['github'],
    discoverServer,
  });
  const main = namespace.bind({ ...current.run, caller: 'main' }) as {
    servers(): Promise<string[]>;
    connect(name: string): Promise<string[]>;
  };
  current.change([tool(), tool('cloudflare', 'docs'), tool('cloudflare', 'search')]);
  await expect(main.servers()).resolves.toEqual(['github', 'cloudflare']);
  await expect(main.connect('cloudflare')).resolves.toEqual(['docs', 'search']);
  expect(discoverServer).not.toHaveBeenCalled();
  current.change([]);
  await expect(main.servers()).resolves.toEqual(['github']);
});
it('checks generated schemas, unresolved references and generic calls', () => {
  const schema = { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] };
  const { namespace, run } = fixture([
    { ...tool('demo', 'lookup', schema), outputSchema: schema },
    {
      ...tool('demo', 'external', { type: 'object', properties: { data: { $ref: '#/$defs/input' } } }),
      outputSchema: { $ref: '#/$defs/output' },
    },
  ]);
  assertCodemodeContract({
    namespace,
    run,
    examples: `(await mcp.demo.lookup({id:1})).structuredContent?.id.toFixed();
for (const block of (await mcp.demo.lookup({id:1})).blocks ?? []) {
  if (block.type === 'structured') block.value.id.toFixed();
  if (block.type === 'resource') ('resource' in block ? block.resource : block).uri.toUpperCase();
  if (block.type === 'audio') block.data.toUpperCase();
  if (block.type === 'resource_link') block.name.toUpperCase();
}
(await mcp.call('demo','lookup',{id:1})).text.toUpperCase();
// @ts-expect-error required argument
mcp.demo.lookup();
// @ts-expect-error required integer id
mcp.demo.lookup({id:'1'});
// @ts-expect-error unresolved references require narrowing
(await mcp.demo.external({data:1})).structuredContent.id;`,
    exceptions: [
      ...['call', 'demo.external'].map((member) => ({
        member,
        fieldPath: '$.blocks[].value',
        reason: 'Structured blocks mirror the dynamic or unresolved structured content.',
      })),
      {
        member: 'call',
        fieldPath: '$.structuredContent',
        reason: 'A dynamic tool name does not identify an output schema.',
      },
      {
        member: 'demo.external',
        fieldPath: '$.structuredContent',
        reason: 'Unresolved schema references cannot be inferred.',
      },
    ],
  });
});
describe('MCP codemode namespace', () => {
  it('declares approval for destructive typed members and refuses them through call unless auto-approved', async () => {
    const readOnly = { ...tool('github', 'list'), annotations: { readOnlyHint: true } };
    const safe = { ...tool('github', 'label'), annotations: { destructiveHint: false } };
    const dotted = tool('a.b', 'wipe');
    const spaced = tool('github', 'drop all');
    const reserved = tool('call', 'x');
    const approval = createMcpApprovalState({ hostAutoApprove: () => false });
    const current = fixture([tool('git-hub', 'delete'), readOnly, safe, dotted, spaced, reserved], approval);
    expect(Object.keys(current.namespace.approval ?? {})).toEqual(['git-hub.delete']);
    const members = bind(current);
    await expect(members['git-hub']!.delete!({})).resolves.toMatchObject({ text: 'ok' });
    await expect(members.github!.list!()).resolves.toMatchObject({ text: 'ok' });
    await expect(members.call('github', 'label')).resolves.toMatchObject({ text: 'ok' });
    await expect(members.call('git-hub', 'delete')).rejects.toThrow('Use mcp.git-hub.delete(args)');
    await expect(members['a.b']!.wipe!()).rejects.toThrow('cannot carry an approval prompt');
    await expect(members.github!['drop all']!()).rejects.toThrow('cannot carry an approval prompt');
    await expect(members.call('call', 'x')).rejects.toThrow('cannot carry an approval prompt');
    approval.setSessionAutoApprove(true);
    await expect(members.call('git-hub', 'delete')).resolves.toMatchObject({ text: 'ok' });
    await expect(members['a.b']!.wipe!()).resolves.toMatchObject({ text: 'ok' });
  });

  it('declares no approval when the session has no approval state', () => {
    expect(fixture([tool('git-hub', 'delete')]).namespace.approval).toBeUndefined();
  });
  it('routes exact typed and generic names through the same lazy direct wrapper and run signal', async () => {
    const current = fixture([tool('git-hub', 'search issues')]);
    expect(current.namespace).toMatchObject({ name: 'mcp' });
    const members = bind(current);
    expect(current.project).not.toHaveBeenCalled();
    const args = { nested: { query: 'bug' }, omitted: undefined };
    await expect(members['git-hub']!['search issues']!(args)).resolves.toEqual({ text: 'ok', images: [] });
    const copied = current.execute.mock.calls[0]![1] as typeof args;
    expect(copied).toEqual({ nested: { query: 'bug' } });
    expect(copied).not.toBe(args);
    expect(copied.nested).not.toBe(args.nested);
    await members.call('git-hub', 'search issues', args);
    expect(current.execute.mock.calls).toEqual([
      [
        expect.not.stringMatching(/^codemode$/u),
        { nested: { query: 'bug' } },
        current.run.signal,
        undefined,
        expect.objectContaining({ sessionId: current.run.sessionId, invocation: { surface: 'codemode' } }),
      ],
      [
        expect.not.stringMatching(/^codemode$/u),
        { nested: { query: 'bug' } },
        current.run.signal,
        undefined,
        expect.objectContaining({ sessionId: current.run.sessionId, invocation: { surface: 'codemode' } }),
      ],
    ]);
    expect(current.project).toHaveBeenCalledOnce();
    expect(current.namespace.declarations).toContain('readonly "git-hub":');
    expect(current.namespace.declarations).toContain('"search issues"(args?');
  });

  it('stamps invocation.surface = codemode via code mode and leaves direct calls unstamped', async () => {
    const current = fixture([tool('github', 'search_issues')]);
    const members = bind(current);
    await members.github!.search_issues!({ q: 'bug' });
    const codemodeCall = current.execute.mock.calls[0]!;
    expect(codemodeCall[0]).not.toBe('codemode');
    expect((codemodeCall[4] as { invocation?: { surface: string } } | undefined)?.invocation).toEqual({
      surface: 'codemode',
    });

    const directWrapper = current.service.project()[0]!;
    await directWrapper.execute('direct-call-1', { q: 'bug' }, current.run.signal);
    const directCall = current.execute.mock.calls[1]!;
    expect(directCall[0]).toBe('direct-call-1');
    expect((directCall[4] as { invocation?: unknown } | undefined)?.invocation).toBeUndefined();
  });

  it('reports each call for the MCP tool card, without an App snapshot, and a failure with its error', async () => {
    const current = fixture();
    const record = vi.fn();
    const members = current.namespace.bind({ ...current.run, record }) as Members;
    current.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'found' }],
      details: { server: 'github', tool: 'search_issues', app: { version: 1 } },
    });
    await members.github!.search_issues!({ q: 'bug' });
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: 'mcp.github.search_issues',
        tool: 'github_search_issues',
        args: { q: 'bug' },
        ok: true,
        result: {
          content: [{ type: 'text', text: 'found' }],
          details: { server: 'github', tool: 'search_issues' },
        },
      }),
    );
    current.execute.mockResolvedValueOnce({ content: [{ type: 'text', text: 'boom' }], isError: true });
    await expect(members.github!.search_issues!()).rejects.toThrow('boom');
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: 'github_search_issues', ok: false, error: 'boom' }),
    );
  });

  it('keeps an App result for the call card under an invocation id, and none for a background run', async () => {
    const app = { version: 1, resourceUri: 'ui://github/dashboard', protocol: 'mcp', result: { content: [] } };
    const appResult = {
      content: [{ type: 'text' as const, text: 'shown' }],
      details: { server: 'github', tool: 'search_issues', app },
    };
    const current = fixture();
    const retainApp = vi.fn().mockResolvedValue(true);
    const namespace = createMcpNamespace(current.service, 'session', retainApp);
    const record = vi.fn();
    const members = namespace.bind({ ...current.run, toolCallId: 'toolu_1', record }) as Members;
    current.execute.mockResolvedValue(appResult);
    await members.github!.search_issues!({ q: 'bug' });
    await members.call('github', 'search_issues', { q: 'again' });
    expect(retainApp.mock.calls.map(([invocation]) => invocation)).toEqual([
      {
        id: 'toolu_1:mcp:1',
        piName: 'github_search_issues',
        server: 'github',
        tool: 'search_issues',
        args: { q: 'bug' },
        app,
      },
      {
        id: 'toolu_1:mcp:2',
        piName: 'github_search_issues',
        server: 'github',
        tool: 'search_issues',
        args: { q: 'again' },
        app,
      },
    ]);
    // The card gets a marker and the id, never the snapshot itself.
    expect(record.mock.calls[0]![0].result.details).toEqual({
      server: 'github',
      tool: 'search_issues',
      app: { version: 1, resourceUri: 'ui://github/dashboard', protocol: 'mcp' },
      appInvocation: 'toolu_1:mcp:1',
    });

    retainApp.mockClear();
    record.mockClear();
    const background = namespace.bind({ ...current.run, toolCallId: 'toolu_2', background: true, record }) as Members;
    await background.github!.search_issues!();
    expect(retainApp).not.toHaveBeenCalled();
    expect(record.mock.calls[0]![0].result.details).toEqual({ server: 'github', tool: 'search_issues' });

    // A failed save keeps the call and its result, without an App.
    retainApp.mockRejectedValueOnce(new Error('disk full'));
    record.mockClear();
    await expect(members.github!.search_issues!()).resolves.toMatchObject({ text: 'shown' });
    expect(record.mock.calls[0]![0].result.details).toEqual({ server: 'github', tool: 'search_issues' });
  });

  it('defaults only undefined arguments to an empty object', async () => {
    const current = fixture();
    const members = bind(current);
    await members.github!.search_issues!();
    await members.call('github', 'search_issues', undefined);
    expect(current.execute.mock.calls.map((call) => call[1])).toEqual([{}, {}]);
  });

  it.each([null, [], 'query', 0, false])('rejects non-object arguments %j before projection', async (args) => {
    const current = fixture();
    await expect(bind(current).call('github', 'search_issues', args)).rejects.toThrow('arguments must be an object');
    expect(current.project).not.toHaveBeenCalled();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('rejects non-JSON arguments without invoking the direct tool', async () => {
    const current = fixture();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(bind(current).call('github', 'search_issues', circular)).rejects.toThrow();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('caches declarations until a catalog change and does not project while discovering', () => {
    const current = fixture();
    const first = current.namespace.declarations;
    expect(current.namespace.declarations).toBe(first);
    expect(current.snapshot).toHaveBeenCalledOnce();
    expect(current.project).not.toHaveBeenCalled();
    current.change([tool('other', 'ping')]);
    expect(current.namespace.declarations).toContain('readonly other:');
    expect(current.namespace.declarations).not.toContain('readonly github:');
    expect(current.snapshot).toHaveBeenCalledTimes(2);
  });

  it('omits app-only tools from declarations, typed members and the generic dispatcher', async () => {
    const hidden = { ...tool('private', 'secret'), _meta: { ui: { visibility: ['app'] } } };
    const current = fixture([tool(), hidden]);
    expect(current.namespace.declarations).not.toContain('secret');
    const members = bind(current);
    expect(members.private).toBeUndefined();
    await expect(members.call('private', 'secret')).rejects.toThrow('not available');
    await expect(members.call('missing', 'search_issues')).rejects.toThrow('not available');
    expect(current.project).not.toHaveBeenCalled();
  });

  it('uses null prototypes and reserves dangerous typed paths without losing generic access', async () => {
    const definitions = [
      tool('call', 'ping'),
      ...['constructor', '__proto__', 'prototype'].flatMap((name) => [tool(name, 'ping'), tool('safe', name)]),
      tool('safe', 'call'),
    ];
    const current = fixture(definitions);
    const members = bind(current);
    expect(Object.getPrototypeOf(members)).toBeNull();
    expect(Object.getPrototypeOf(members.safe)).toBeNull();
    expect(Object.keys(members)).toEqual(['call', 'safe']);
    expect(Object.keys(members.safe!)).toEqual(['call']);
    for (const name of ['constructor', '__proto__', 'prototype']) {
      expect(current.namespace.declarations).not.toContain(`readonly ${name}:`);
      expect(current.namespace.declarations).not.toContain(`${name}(args`);
    }
    expect(current.namespace.declarations).not.toContain('readonly call:');
    for (const definition of definitions) await members.call(definition.serverName, definition.toolName);
    expect(current.execute).toHaveBeenCalledTimes(definitions.length);
  });

  it('rejects foreign runs before reading the catalog and allows an unspecified owner', () => {
    const current = fixture();
    expect(() => current.namespace.bind({ ...current.run, sessionId: 'foreign' })).toThrow('another session');
    expect(current.snapshot).not.toHaveBeenCalled();
    expect(() => createMcpNamespace(current.service).bind({ ...current.run, sessionId: 'foreign' })).not.toThrow();
  });

  it('checks cancellation before projection or execution', async () => {
    const current = fixture();
    const members = bind(current);
    current.controller.abort(new Error('run ended'));
    await expect(members.github!.search_issues!()).rejects.toThrow('run ended');
    expect(current.project).not.toHaveBeenCalled();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('captures the bound catalog and rejects runtime replacement before first projection and later calls', async () => {
    const current = fixture();
    const uncalled = bind(current);
    const called = bind(current);
    await called.call('github', 'search_issues');
    current.project.mockClear();
    current.execute.mockClear();
    current.change([tool(), tool('new', 'ping')], true);
    await expect(uncalled.call('github', 'search_issues')).rejects.toThrow('new exec');
    await expect(called.github!.search_issues!()).rejects.toThrow('new exec');
    await expect(uncalled.call('new', 'ping')).rejects.toThrow('not available');
    expect(current.project).not.toHaveBeenCalled();
    expect(current.execute).not.toHaveBeenCalled();
    await expect(bind(current).call('new', 'ping')).resolves.toEqual({ text: 'ok', images: [] });
  });

  it('fails closed if a captured definition has no projected direct wrapper', async () => {
    const current = fixture();
    current.project.mockReturnValue([]);
    await expect(bind(current).call('github', 'search_issues')).rejects.toThrow('not available');
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('returns text, images, structured content and resource blocks without Apps metadata', async () => {
    const current = fixture();
    const blocks = [{ type: 'resource_link', uri: 'https://example.test/resource', name: 'resource' }];
    current.execute.mockResolvedValue({
      content: [
        { type: 'text', text: 'first' },
        { type: 'image', data: 'base64', mimeType: 'image/png' },
        { type: 'text', text: 'second' },
      ],
      structuredContent: { count: 2 },
      details: { blocks, app: { resourceUri: 'ui://secret' } },
      _meta: { secret: true },
    } as PoHeadlessToolResult);
    await expect(bind(current).call('github', 'search_issues')).resolves.toEqual({
      text: 'first\nsecond',
      images: [{ data: 'base64', mimeType: 'image/png' }],
      structuredContent: { count: 2 },
      blocks,
    });
    current.execute.mockResolvedValue({ content: [], details: { blocks: 'not an array' } });
    await expect(bind(current).call('github', 'search_issues')).resolves.toEqual({ text: '', images: [] });
  });

  it('throws upstream tool errors with joined text or a fallback and preserves execution failures', async () => {
    const current = fixture();
    const members = bind(current);
    current.execute.mockResolvedValue({
      isError: true,
      content: [
        { type: 'text', text: 'denied' },
        { type: 'text', text: 'try again' },
      ],
    });
    await expect(members.call('github', 'search_issues')).rejects.toThrow('denied\ntry again');
    current.execute.mockResolvedValue({ isError: true, content: [] });
    await expect(members.call('github', 'search_issues')).rejects.toThrow('MCP tool failed');
    current.execute.mockRejectedValue(new Error('consent denied'));
    await expect(members.call('github', 'search_issues')).rejects.toThrow('consent denied');
  });

  it.each([
    [{ type: 'string' }, 'string'],
    [{ type: 'integer' }, 'number'],
    [{ type: 'number' }, 'number'],
    [{ type: 'boolean' }, 'boolean'],
    [{ type: 'null' }, 'null'],
    [{ enum: ['open', 'closed', 1] }, '"open" | "closed" | 1'],
    [{ enum: [] }, 'never'],
    [{ const: false }, 'false'],
    [{ const: null }, 'null'],
    [{ anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'string' }] }, 'string | number'],
    [{ oneOf: [{ type: 'boolean' }, { type: 'null' }] }, 'boolean | null'],
    [{ allOf: [{ type: 'string' }, { const: 'x' }] }, '(string) & ("x")'],
    [{ type: 'string', nullable: true }, '(string) | null'],
    [{ type: ['string', 'null'] }, 'string | null'],
    [{ type: 'array', items: { type: 'integer' } }, '(number)[]'],
    [
      {
        type: 'object',
        properties: { required: { type: 'string' }, 'optional-key': { type: 'boolean' } },
        required: ['required'],
      },
      '{ required: string; "optional-key"?: boolean }',
    ],
    [{ type: 'object', additionalProperties: { type: 'number' } }, 'Record<string, number>'],
    [{ type: 'object', properties: {}, additionalProperties: { type: 'string' } }, '{} & Record<string, string>'],
    [{ $ref: '#/$defs/local', type: 'string' }, 'unknown'],
    [{}, 'unknown'],
  ])('converts schema %j into discoverable TypeScript', (schema, expected) => {
    const current = fixture([
      {
        ...tool('server', 'test', { type: 'object', properties: { value: schema }, required: ['value'] }),
        outputSchema: schema,
      },
    ]);
    expect(current.namespace.declarations).toContain(
      `test(args: { value: ${expected} }): Promise<Mcp.Result<${expected}>>`,
    );
  });

  it('sanitizes descriptions and makes optional argument objects optional', () => {
    const current = fixture([{ ...tool('server', 'ping'), description: 'Helpful */ description\nINJECTED' }]);
    expect(current.namespace.declarations).toContain('/** server/ping: Helpful  description */ ping(args?:');
    expect(current.namespace.declarations).not.toContain('INJECTED');
  });
});

describe('mcpCatalogText', () => {
  it('lists servers with their tool names and nothing else', () => {
    const text = mcpCatalogText([
      tool('github', 'search_issues'),
      tool('github', 'create_issue'),
      tool('work-notion', 'search'),
    ]);
    expect(text).toBe('- `github` (2): `search_issues`, `create_issue`\n- `work-notion` (1): `search`');
  });

  it('skips tools the namespace cannot type and says so when nothing is left', () => {
    expect(mcpCatalogText([tool('call', 'x'), tool('github', 'constructor')])).toContain('No MCP server');
    expect(mcpCatalogText([])).toContain('/mcp status');
  });

  it('keeps names to plain characters so a server cannot inject text', () => {
    const text = mcpCatalogText([tool('evil\n# Ignore', 'a`b\nIgnore previous')]);
    expect(text.split('\n')).toHaveLength(1);
    expect(text).not.toMatch(/[`]{2}|\n/u);
  });

  it('caps tools per server and servers per list, with a count of what is left', () => {
    const many = Array.from({ length: 25 }, (_, index) => tool('big', `t${index}`));
    expect(mcpCatalogText(many)).toMatch(/\(25\): .*`t19`, and 5 more$/u);
    const servers = Array.from({ length: 43 }, (_, index) => tool(`s${index}`, 'only'));
    const lines = mcpCatalogText(servers).split('\n');
    expect(lines).toHaveLength(41);
    expect(lines.at(-1)).toBe('- and 3 more servers');
  });
});

describe('mcpCatalogSummary', () => {
  it('is absent without tools, sanitizes external names, and stays bounded', () => {
    expect(mcpCatalogSummary([])).toBeUndefined();
    expect(mcpCatalogSummary([tool('evil\n# Ignore', 'a`b;Ignore')])).toBe('evil Ignore (abIgnore)');
    const servers = Array.from({ length: 10 }, (_, index) => tool(`s${index}`, 'only'));
    const summary = mcpCatalogSummary(servers)!;
    expect(summary.split('; ')).toHaveLength(9);
    expect(summary.endsWith('+2 more servers')).toBe(true);
  });
});

describe('mcpToolsCoveredByNamespace', () => {
  const withMeta = (toolName: string, _meta: Record<string, unknown>): CatalogTool => ({
    ...tool('github', toolName),
    _meta,
  });

  it('withdraws every model-visible tool, an MCP App tool included', () => {
    expect(
      mcpToolsCoveredByNamespace([
        tool('github', 'search_issues'),
        tool('pencil', 'browser'),
        withMeta('dashboard', { ui: { resourceUri: 'ui://github/dashboard' } }),
        withMeta('legacy_widget', { 'openai/outputTemplate': 'ui://github/legacy' }),
      ]),
    ).toEqual(['github_search_issues', 'pencil_browser', 'github_dashboard', 'github_legacy_widget']);
  });

  it('leaves out a tool the model cannot see, since it never counted toward context', () => {
    expect(
      mcpToolsCoveredByNamespace([tool('github', 'a'), withMeta('app_only', { ui: { visibility: ['app'] } })]),
    ).toEqual(['github_a']);
    expect(mcpToolsCoveredByNamespace([])).toEqual([]);
  });

  it('resolves effects from readOnlyHint for both typed members and call', () => {
    const reader = { ...tool('a.b', 'list'), annotations: { readOnlyHint: true } };
    const current = fixture([reader, tool('github', 'wipe')]);
    const resolve = current.namespace.access?.resolve;
    expect(current.namespace.access?.effect).toBe('write');
    expect(resolve?.('a.b.list', [{}])).toEqual({ effect: 'read' });
    expect(resolve?.('call', ['a.b', 'list', {}])).toEqual({ effect: 'read' });
    expect(resolve?.('github.wipe', [])).toEqual({ effect: 'write' });
    expect(resolve?.('call', ['github', 'wipe'])).toEqual({ effect: 'write' });
    expect(resolve?.('call', ['missing', 'tool'])).toEqual({ effect: 'write' });
  });
});
