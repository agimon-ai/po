import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import type { PoIsolateService } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

import {
  REMOTE_DEFAULT_EXEC_TIMEOUT_MS,
  REMOTE_MAX_EXEC_TIMEOUT_MS,
  RemoteExecToolSchema,
} from '../../../src/schemas/codemodeTools';
import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createCodemodeTools } from '../../../src/services/codemodeTools';
import {
  bindCodemodeMcpTool,
  CODEMODE_MCP_TOOLS_SERVICE,
  type CodemodeMcpToolCatalog,
} from '../../../src/services/mcpTools';

function fakeExecution(): PoHeadlessExecutionContext {
  return {
    sessionId: 'session-1',
    cwd: '/repo',
    caller: 'main',
    environment: {},
    selection: { mode: 'default', state: {} },
  } as unknown as PoHeadlessExecutionContext;
}

describe('bindCodemodeMcpTool', () => {
  it('binds foreground-only discover and exec over portable namespaces and refreshes on catalog changes', async () => {
    const registry = createCodemodeRegistry();
    registry.register('pkg-portable', {
      name: 'portable',
      summary: 'Portable namespace',
      declarations: 'declare const portable: { ping(): Promise<string>; };',
      portable: true,
      bind: () => ({ ping: async () => 'pong' }),
    });
    registry.register('pkg-local', {
      name: 'localOnly',
      summary: 'Local-only namespace',
      declarations: 'declare const localOnly: { secret(): Promise<string>; };',
      bind: () => ({ secret: async () => 'nope' }),
    });

    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: false,
      run: vi.fn(async (request) => {
        expect(Object.keys(request.globals)).toContain('portable');
        expect(Object.keys(request.globals)).not.toContain('localOnly');
        expect(request.deadlineMs).toBeLessThanOrEqual(REMOTE_MAX_EXEC_TIMEOUT_MS);
        const ping = (request.globals['portable'] as { ping: () => Promise<string> }).ping;
        return { ok: true as const, value: await ping() };
      }),
    };

    const remoteTools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      allowBackground: false,
      defaultTimeoutMs: REMOTE_DEFAULT_EXEC_TIMEOUT_MS,
      maxTimeoutMs: REMOTE_MAX_EXEC_TIMEOUT_MS,
    });

    const listeners = new Set<() => void>();
    const catalog: CodemodeMcpToolCatalog = {
      get: (name) => (name === 'discover' ? remoteTools.discover : remoteTools.exec),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const refresh = vi.fn();
    const abort = new AbortController();
    const mcpContext = {
      execution: fakeExecution(),
      services: {
        get: <T>(name: string) => (name === CODEMODE_MCP_TOOLS_SERVICE ? (catalog as T) : undefined),
      },
      selection: { read: () => fakeExecution().selection, change: async () => undefined },
      loadContext: () => ({}) as never,
      signal: abort.signal,
      refresh,
    } satisfies PoMcpPluginContext;

    const discover = bindCodemodeMcpTool(mcpContext, 'discover');
    const exec = bindCodemodeMcpTool(mcpContext, 'exec');

    expect(discover.annotations?.readOnlyHint).toBe(true);
    expect(exec.parameters).toBe(RemoteExecToolSchema);
    expect(exec.description).toContain('QuickJS');
    expect(exec.description).toContain('discover()');
    expect(exec.description).not.toContain('portable');
    expect(exec.description).not.toContain('localOnly');

    const discovered = await discover.execute('call-1', {}, undefined, undefined, fakeExecution());
    expect(discovered.content[0]).toMatchObject({ type: 'text' });
    expect((discovered.content[0] as { text: string }).text).toContain('portable');
    expect((discovered.content[0] as { text: string }).text).not.toContain('localOnly');

    const ran = await exec.execute(
      'call-2',
      { code: 'return await portable.ping();' },
      undefined,
      undefined,
      fakeExecution(),
    );
    expect(ran.isError).toBeFalsy();
    expect((ran.content[0] as { text: string }).text).toContain('pong');

    const bgRefused = await exec.execute(
      'call-3',
      { code: 'return 1;', background: true } as never,
      undefined,
      undefined,
      fakeExecution(),
    );
    expect(bgRefused.isError).toBe(true);
    expect((bgRefused.content[0] as { text: string }).text).toContain('Background execution is not available');

    for (const listener of listeners) listener();
    expect(refresh).toHaveBeenCalledTimes(2);
    abort.abort();
    expect(listeners.size).toBe(0);
    await remoteTools.dispose();
  });

  it('throws when the remote code mode service is unavailable', () => {
    const mcpContext = {
      execution: fakeExecution(),
      services: { get: () => undefined },
      selection: { read: () => fakeExecution().selection, change: async () => undefined },
      loadContext: () => ({}) as never,
      signal: new AbortController().signal,
      refresh: vi.fn(),
    } satisfies PoMcpPluginContext;

    expect(() => bindCodemodeMcpTool(mcpContext, 'exec')).toThrow('Remote code mode tool is unavailable: exec');
  });
});
