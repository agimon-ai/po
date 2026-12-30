import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import type { AuthorCatalog } from '../../src/services/authorCatalog/type';
import { createAuthorFeedbackLedger } from '../../src/services/authorFeedbackLedger';
import { createWebmcpNamespace } from '../../src/services/webmcpNamespace';
import type { AuthorViewportCatalogSnapshot, UseAuthorToolInput } from '../../src/types/author';

function fixture() {
  const snapshot: AuthorViewportCatalogSnapshot = { catalogToken: 'token', tools: [], alias: 'review' };
  const structured = { error: { code: 'STALE_DOCUMENT' } };
  const catalog = {
    open: vi.fn(async (path: string, _signal?: AbortSignal, alias?: string) => ({ path, byteLength: 1, alias })),
    describe: vi.fn(async () => snapshot),
    execute: vi.fn(async (_input: UseAuthorToolInput, _signal?: AbortSignal) => ({
      catalogToken: 'token',
      name: 'read',
      result: structured,
    })),
  } satisfies AuthorCatalog;
  const controller = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const run: PoCodemodeRun = {
    sessionId: 'session',
    signal: controller.signal,
    onDispose: (cleanup) => {
      cleanups.push(cleanup);
    },
  };
  let active = true;
  const namespace = createWebmcpNamespace(catalog, 'session', () => {
    if (!active) throw new Error('inactive');
  });
  const members = namespace.bind(run) as {
    open(input: unknown): Promise<unknown>;
    describe(input?: unknown): Promise<AuthorViewportCatalogSnapshot>;
    call(input: unknown): Promise<unknown>;
  };
  return {
    snapshot,
    structured,
    catalog,
    controller,
    cleanups,
    run,
    namespace,
    members,
    deactivate: () => {
      active = false;
    },
  };
}
const input = () => ({ alias: 'review', catalogToken: 'token', name: 'read', arguments: { nested: { value: 1 } } });

describe('Author WebMCP namespace', () => {
  it('compiles with and without the ledger', () => {
    const { namespace, run, catalog, snapshot } = fixture();
    const exceptions = [
      { member: 'call', fieldPath: '$', reason: 'Canvas tools supply their own results without output schemas.' },
      {
        member: 'describe',
        fieldPath: '$.tools[].inputSchema.*',
        reason: 'Canvases supply arbitrary JSON Schema keywords.',
      },
    ];
    const withLedger = createWebmcpNamespace(catalog, 'session', () => undefined, createAuthorFeedbackLedger());
    for (const variant of [namespace, withLedger]) {
      expect(variant.declarations.match(/declare const webmcp:/g)).toHaveLength(1);
    }
    assertCodemodeContract({ namespace, run, exceptions, fixtures: [{ member: 'describe', result: snapshot }] });
    assertCodemodeContract({
      namespace: withLedger,
      run,
      exceptions,
      examples: `(await webmcp.pendingAnnotations()).captures[0].open[0].comment.toUpperCase();`,
    });
  });
  it('has only generic null-prototype members and static declarations', () => {
    const f = fixture();
    expect(f.namespace.name).toBe('webmcp');
    expect(Object.getPrototypeOf(f.members)).toBeNull();
    expect(Object.keys(f.members)).toEqual(['open', 'describe', 'call']);
    expect(f.namespace.declarations).toContain('catalogToken: string');
    expect(f.namespace).not.toHaveProperty('portable');
    expect(f.namespace).not.toHaveProperty('deny');
    expect(() => f.namespace.bind({ ...f.run, sessionId: 'other' })).toThrow('another session');
  });

  it('binds while inactive but rejects methods', async () => {
    const f = fixture();
    f.deactivate();
    expect(() => f.namespace.bind(f.run)).not.toThrow();
    await expect(f.members.describe()).rejects.toThrow('inactive');
    await expect(f.members.call(input())).rejects.toThrow('inactive');
    expect(f.catalog.describe).not.toHaveBeenCalled();
    expect(f.catalog.execute).not.toHaveBeenCalled();
  });

  it('uses existing parsers and passes the signal and alias', async () => {
    const f = fixture();
    await f.members.describe();
    expect(f.catalog.describe).toHaveBeenLastCalledWith(f.run.signal, undefined);
    await f.members.describe({ alias: 'review' });
    expect(f.catalog.describe).toHaveBeenLastCalledWith(f.run.signal, 'review');
    await expect(f.members.describe({ extra: true })).rejects.toThrow('optional alias');
    await expect(f.members.describe({ alias: 'INVALID' })).rejects.toThrow('alias');
    await expect(f.members.call({ ...input(), catalogToken: undefined })).rejects.toThrow('catalogToken');
    await expect(f.members.call({ ...input(), arguments: [] })).rejects.toThrow('arguments');
    await expect(f.members.call({ ...input(), extra: true })).rejects.toThrow('invalid');
  });

  it('opens a canvas through the shared parser and catalog', async () => {
    const f = fixture();
    await expect(f.members.open({ path: 'docs/a.md', alias: 'review' })).resolves.toEqual({
      path: 'docs/a.md',
      byteLength: 1,
      alias: 'review',
    });
    expect(f.catalog.open).toHaveBeenLastCalledWith('docs/a.md', f.run.signal, 'review');
    await expect(f.members.open({ path: '' })).rejects.toThrow('path');
    f.deactivate();
    await expect(f.members.open({ path: 'docs/a.md' })).rejects.toThrow('inactive');
  });

  it('detaches inputs and results and preserves structured errors as data', async () => {
    const f = fixture();
    const args = input();
    const pending = f.members.call(args);
    args.arguments.nested.value = 2;
    const result = await pending;
    expect(f.catalog.execute).toHaveBeenCalledWith({ ...input() }, f.run.signal);
    expect(result).toEqual(f.structured);
    expect(result).not.toBe(f.structured);
    (result as typeof f.structured).error.code = 'changed';
    expect(f.structured.error.code).toBe('STALE_DOCUMENT');
    const snapshot = await f.members.describe();
    snapshot.tools.push({ name: 'fake', label: '', description: '', inputSchema: {} });
    expect(f.snapshot.tools).toEqual([]);
  });

  it('does not refresh stale tokens', async () => {
    const f = fixture();
    f.catalog.execute.mockRejectedValue(new Error('stale token'));
    await expect(f.members.call(input())).rejects.toThrow('stale token');
    expect(f.catalog.execute).toHaveBeenCalledTimes(1);
    expect(f.catalog.describe).not.toHaveBeenCalled();
  });

  it('reports each call to exec under the Author tool card, with the whole execution as details', async () => {
    const f = fixture();
    const record = vi.fn();
    const members = f.namespace.bind({ ...f.run, record }) as typeof f.members;
    await expect(members.call(input())).resolves.toEqual(f.structured);
    f.catalog.execute.mockRejectedValueOnce(new Error('stale token'));
    await expect(members.call(input())).rejects.toThrow('stale token');
    const calls = record.mock.calls.map(([call]) => call);
    expect(calls.map((call) => [call.name, call.tool, call.ok])).toEqual([
      ['webmcp.call', 'use_author_tools', true],
      ['webmcp.call', 'use_author_tools', false],
    ]);
    expect(calls[0].args).toEqual(input());
    expect(calls[0].result.details).toEqual({ catalogToken: 'token', name: 'read', result: f.structured });
  });
  for (const method of ['describe', 'call'] as const) {
    it(`${method} checks abort before dispatch`, async () => {
      const f = fixture();
      f.controller.abort(new Error('cancelled'));
      await expect(f.members[method](input())).rejects.toThrow('cancelled');
      expect(f.catalog.describe).not.toHaveBeenCalled();
      expect(f.catalog.execute).not.toHaveBeenCalled();
    });
    for (const ending of ['abort', 'dispose', 'inactive'] as const) {
      it(`${method} checks ${ending} after awaiting`, async () => {
        const f = fixture();
        const pending = f.members[method](method === 'call' ? input() : {});
        if (ending === 'abort') f.controller.abort(new Error('cancelled'));
        if (ending === 'dispose') for (const cleanup of f.cleanups) await cleanup();
        if (ending === 'inactive') f.deactivate();
        await expect(pending).rejects.toThrow(
          ending === 'abort' ? 'cancelled' : ending === 'dispose' ? 'disposed' : 'inactive',
        );
      });
    }
  }
});

describe('webmcp namespace access', () => {
  it('declares member effects', () => {
    const access = fixture().namespace.access;
    expect(access?.effect).toBe('write');
    expect(access?.members?.describe?.effect).toBe('read');
    expect(access?.members?.open?.effect).toBe('session');
  });
});
