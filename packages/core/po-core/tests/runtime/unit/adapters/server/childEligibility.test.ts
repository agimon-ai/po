import { describe, expect, it, vi } from 'vitest';

import type { PoChildSessionRequest } from '../../../../../src/exports/childSession';
import type { PoCodemodeEffect } from '../../../../../src/schemas/codemode';
import { NATIVE_TOOL_EFFECTS } from '../../../../../src/services/nativeChildTools';
import { NATIVE_TOOL_EFFECTS as EDGE_NATIVE_TOOL_EFFECTS } from '../../../../../src/services/nativeChildTools/index.edge';
import {
  composeDirectHarnessRequestOptions,
  offersMember,
  type ChildCodeBinding,
} from '../../../../../src/systems/child/adapters/headlessChildTools';
import type { HeadlessSessionState } from '../../../../../src/systems/main/adapters/headlessSessionState';
import { createToolSurfaceClosures } from '../../../../../src/systems/main/adapters/headlessSessionTools';

function request(policy: Partial<PoChildSessionRequest> = {}): PoChildSessionRequest {
  return {
    runId: 'run-1',
    parentSessionId: 'parent-session',
    scope: { rootSessionId: 'parent-session', scopeKey: 'test' },
    source: { kind: 'fresh' },
    agent: 'writer',
    task: 'do the thing',
    cwd: '/tmp',
    environment: {},
    ...policy,
  };
}

const poTool = (name: string, effect?: PoCodemodeEffect) => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  execute: vi.fn(async () => ({ content: [] })),
  ...(effect ? { effect } : {}),
});

function parent(options: { denied?: string[]; effects?: PoCodemodeEffect[]; members?: string[] } = {}) {
  const tools = [poTool('exec'), poTool('discover'), poTool('notes', 'read'), poTool('publish', 'write'), poTool('x')];
  const bindChild = vi.fn((_names: readonly string[], _binding?: ChildCodeBinding) => tools as never);
  return {
    tools: tools as never,
    bindChild,
    codeMode: { bounded: true, operations: ['read', 'write'], members: options.members ?? ['design'] },
    allows: (name: string) => !(options.denied ?? []).includes(name),
    allowsEffect: (effect: PoCodemodeEffect) => options.effects === undefined || options.effects.includes(effect),
  };
}

const compose = (policy: Partial<PoChildSessionRequest>, from = parent()) => {
  const result = composeDirectHarnessRequestOptions(request(policy), undefined, false, from);
  return { result, binding: from.bindChild.mock.calls.at(-1)?.[1] };
};

describe('child eligibility plumbing', () => {
  it.each(['discover', 'exec'])('keeps Plan child %s restricted across parent tool refreshes', async (name) => {
    function gate() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }
    const selection = gate();
    const host = {
      status: { ready: true },
      settled: () => selection.promise,
      awaitDispatchReady: ({ signal }: { signal?: AbortSignal } = {}) => {
        if (signal?.aborted) return Promise.reject(signal.reason);
        return new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal?.reason);
          signal?.addEventListener('abort', onAbort, { once: true });
          selection.promise.then(
            () => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            },
            (error: unknown) => {
              signal?.removeEventListener('abort', onAbort);
              reject(error);
            },
          );
        });
      },
      ownsCodeTool: vi.fn(() => true),
      allowsToolCapability: vi.fn((_name: string) => true),
    };
    const state = {
      options: {},
      runtime: { replaceTools: vi.fn() },
      toolLine: Promise.resolve(),
      headlessHost: host,
    } as unknown as HeadlessSessionState;
    const { applyToolSurface, applyLatestTools } = createToolSurfaceClosures(state);
    const initial = [poTool('discover'), poTool('exec')];
    await applyToolSurface(initial as never);
    const lane = composeDirectHarnessRequestOptions(
      request({
        tools: ['read'],
        capabilityCeiling: { allowedTools: ['read'], effects: ['read', 'session'], allowMcpTools: false },
      }),
      undefined,
      true,
      { ...parent(), tools: state.appliedChildTools, bindChild: state.bindChildTools },
    );
    const carrier = lane.tools!.find((candidate) => candidate.name === name)!;
    const invoke = (abortSignal?: AbortSignal) =>
      carrier.execute('id', {}, vi.fn(), {} as never, {} as never, { abortSignal } as never);
    const current = [poTool('discover'), poTool('exec')];
    const refresh = gate();
    vi.mocked(state.runtime.replaceTools).mockReturnValueOnce(refresh.promise);
    state.appliedPackageTools = current as never;
    const applied = applyLatestTools();
    await vi.waitFor(() => expect(state.toolSurfaceReady).toBe(false));
    const duringRefresh = invoke();
    refresh.resolve();
    await Promise.all([duringRefresh, applied]);
    const execute = current.find((tool) => tool.name === name)!.execute;
    expect(execute).toHaveBeenCalledWith(
      'id',
      {},
      undefined,
      expect.any(Function),
      expect.objectContaining({
        caller: 'child',
        restrictedTools: ['read'],
        callerToolNames: expect.not.arrayContaining(['write']),
      }),
    );
    expect(initial.find((tool) => tool.name === name)!.execute).not.toHaveBeenCalled();
    host.status.ready = false;
    const controller = new AbortController();
    const cancelled = invoke(controller.signal);
    controller.abort(new Error('child stopped'));
    await expect(cancelled).rejects.toThrow('child stopped');
    const pending = invoke();
    host.ownsCodeTool.mockReturnValue(false);
    host.status.ready = true;
    selection.resolve();
    await expect(pending).rejects.toThrow('Nothing ran');
    await expect(invoke()).rejects.toThrow('Nothing ran');
    host.ownsCodeTool.mockReturnValue(true);
    host.allowsToolCapability.mockImplementation((candidate) => candidate === name);
    await expect(invoke()).rejects.toThrow('Nothing ran');
    host.allowsToolCapability.mockReturnValue(true);
    await applyToolSurface(current.filter((tool) => tool.name === name) as never);
    await expect(invoke()).rejects.toThrow('Nothing ran');
    expect(execute).toHaveBeenCalledOnce();
  });
  it('exports the same native tool effects on Node and Edge', () => {
    expect(EDGE_NATIVE_TOOL_EFFECTS).toEqual(NATIVE_TOOL_EFFECTS);
    expect(NATIVE_TOOL_EFFECTS.read).toBe('read');
    expect(NATIVE_TOOL_EFFECTS.write).toBe('write');
    expect(NATIVE_TOOL_EFFECTS.bash).toBe('write');
  });

  it('matches offered namespaces and dotted members', () => {
    const offered = new Set(['design', 'lint.check']);
    expect(offersMember(offered, 'design.metadata')).toBe(true);
    expect(offersMember(offered, 'design.a.b')).toBe(true);
    expect(offersMember(offered, 'lint.check')).toBe(true);
    expect(offersMember(offered, 'lint.reload')).toBe(false);
    expect(offersMember(offered, 'designer.metadata')).toBe(false);
  });

  it('filters native and borrowed tools by the effect ceiling, keeping the carrier pair', () => {
    const { result, binding } = compose({
      tools: ['read', 'write', 'notes', 'publish', 'x'],
      capabilityCeiling: { effects: ['read', 'session'] },
    });
    expect(result.activeToolNames).toEqual(['exec', 'discover', 'notes']);
    expect(result.codeModeOperations).toEqual(['read']);
    expect(binding!.childAllowsEffect!('read')).toBe(true);
    expect(binding!.childAllowsEffect!('write')).toBe(false);
  });

  it('intersects the child ceiling with the parent effect restriction', () => {
    const { result, binding } = compose(
      { tools: ['read', 'write', 'notes', 'publish'] },
      parent({ effects: ['read'] }),
    );
    expect(result.activeToolNames).toEqual(['exec', 'discover', 'notes']);
    expect(binding!.childAllowsEffect!('session')).toBe(false);
  });

  it('builds childAllowsMember from offered members and the live carrier pair', () => {
    const denied: string[] = [];
    const from = { ...parent(), allows: (name: string) => !denied.includes(name) };
    const { binding } = compose({ tools: ['read'], excludeTools: ['design.restart'] }, from);
    expect(binding!.childAllowsMember!('design.metadata')).toBe(true);
    expect(binding!.childAllowsMember!('design.restart')).toBe(false);
    expect(binding!.childAllowsMember!('lint.check')).toBe(false);
    denied.push('exec');
    expect(binding!.childAllowsMember!('design.metadata')).toBe(false);
  });

  it('exposes only read members when an allowlist has no effect ceiling', () => {
    const { binding } = compose({ tools: ['read'], capabilityCeiling: { allowedTools: ['read'] } });
    expect(binding!.childAllowsEffect!('read')).toBe(true);
    expect(binding!.childAllowsEffect!('write')).toBe(false);
  });

  it('reports offered members and granted effects for a remote child', () => {
    const { result } = compose(
      { tools: ['read'], excludeTools: ['lint'], capabilityCeiling: { effects: ['read', 'session'] } },
      parent({ members: ['design', 'lint'] }),
    );
    expect(result.codeModeMembers).toEqual(['design']);
    expect(result.codeModeEffects).toEqual(['read', 'session']);
    const open = compose({ tools: ['read'] }).result;
    expect(open.codeModeEffects).toEqual(['read', 'session', 'write']);
  });

  it('defers to the parent live member check', () => {
    const live = { allowed: true };
    const { binding } = compose(
      { tools: ['read'] },
      Object.assign(parent(), { childAllowsMember: () => live.allowed }),
    );
    expect(binding!.childAllowsMember!('design.metadata')).toBe(true);
    live.allowed = false;
    expect(binding!.childAllowsMember!('design.metadata')).toBe(false);
  });

  it('adds the carrier pair for code mode but an empty allowlist grants nothing behind it', () => {
    const { result, binding } = compose({ requireCodeMode: true, capabilityCeiling: { allowedTools: [] } });
    expect(result.activeToolNames).toEqual(['exec', 'discover']);
    expect(result.codeModeOperations).toEqual([]);
    expect(binding!.childAllowsMember!('design.metadata')).toBe(false);
    expect(binding!.childAllowsEffect!('read')).toBe(false);
    expect(binding!.childAllows('read')).toBe(false);
    expect(result.codeModeMembers).toEqual([]);
    expect(result.codeModeEffects).toEqual([]);
  });
});
