import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoIsolateRequest, PoIsolateResult, PoIsolateService } from '@agimon-ai/po-core/platform';
import {
  DI_TX_PARTICIPANT_SYMBOL,
  type DiCellFactory,
  type PreparedCellSwap,
} from '@agimon-ai/po-core/serverTransaction';
import { describe, expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createCodemodeTools } from '../../../src/services/codemodeTools';

type Loose = { readonly [key: string]: Loose } & ((...args: unknown[]) => Loose);
type Script = (globals: Loose, request: PoIsolateRequest) => unknown;

function fakeIsolate(scripts: Record<string, Script>, liveObjects = true): PoIsolateService {
  return {
    abiVersion: 1,
    liveObjects,
    async run(request): Promise<PoIsolateResult> {
      try {
        return { ok: true, value: await scripts[request.source]!(request.globals as unknown as Loose, request) };
      } catch (error) {
        return { ok: false, error: { kind: 'error', name: (error as Error).name, message: (error as Error).message } };
      }
    },
  };
}

const execution = { sessionId: 'session-1', cwd: '/repo' } as unknown as PoHeadlessExecutionContext;

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? '').join('\n');

function demo(calls: string[]): PoCodemodeNamespace {
  return {
    name: 'demo',
    summary: 'Demo namespace',
    declarations: 'declare const demo: {\n  /** Says hi. */\n  hello(): string;\n};',
    bind: () => ({
      hello: () => {
        calls.push('hello');
        return 'hi';
      },
    }),
  };
}

describe('codemode namespace revocation', () => {
  const catching = async (call: () => unknown): Promise<string> => {
    try {
      return String(await call());
    } catch (error) {
      return `${(error as { code?: string }).code}:${String((error as { ran?: boolean }).ran)}`;
    }
  };

  it('revokes a bound non-approval member after its registration is disposed mid-exec', async () => {
    const calls: string[] = [];
    const registry = createCodemodeRegistry();
    const registration = registry.register('pkg-demo', demo(calls));
    const isolate = fakeIsolate({
      main: async (g) => {
        const before = await Promise.resolve(g.demo.hello());
        registration.dispose();
        const after = await Promise.resolve()
          .then(() => g.demo.hello())
          .catch((error: { code?: string; ran?: boolean }) => `${error.code}:${String(error.ran)}`);
        return `${String(before)}|${String(after)}`;
      },
    });
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await tools.exec.execute('e', { code: 'main' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('hi|gate/inactive_namespace:false');
    expect(calls).toEqual(['hello']);
    expect(registry.list()).toEqual([]);
  });

  it('revokes a bound non-approval member after its source goes inactive mid-exec', async () => {
    const calls: string[] = [];
    const active = new Set(['pkg-demo']);
    const registry = createCodemodeRegistry({ isActive: (source) => active.has(source) });
    registry.register('pkg-demo', demo(calls));
    const isolate = fakeIsolate({
      main: async (g) => {
        const before = await Promise.resolve(g.demo.hello());
        active.delete('pkg-demo');
        return `${String(before)}|${await catching(() => g.demo.hello())}`;
      },
    });
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await tools.exec.execute('e', { code: 'main' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('hi|gate/inactive_namespace:false');
    expect(calls).toEqual(['hello']);
    expect(registry.list()).toEqual([]);
  });

  it('does not re-authorize members bound before a mode goes OFF then ON again', async () => {
    const calls: string[] = [];
    let modeOn = true;
    const registry = createCodemodeRegistry({ matches: () => modeOn });
    registry.register('pkg-demo', { ...demo(calls), when: { state: { mode: 'help' } } });
    const isolate = fakeIsolate({
      main: async (g) => {
        const before = await Promise.resolve(g.demo.hello());
        modeOn = false;
        registry.refresh();
        modeOn = true;
        registry.refresh();
        return `${String(before)}|${await catching(() => g.demo.hello())}`;
      },
    });
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await tools.exec.execute('e', { code: 'main' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('hi|gate/inactive_namespace:false');
    expect(calls).toEqual(['hello']);
    // A fresh exec in the new activation generation binds and runs normally.
    const again = fakeIsolate({ main: async (g) => g.demo.hello() });
    const next = createCodemodeTools({ registry, isolate: () => again });
    expect(textOf(await next.exec.execute('e', { code: 'main' }, undefined, undefined, execution))).toContain('hi');
  });

  it('hides when-gated namespaces while their mode is off and fails closed without matches', () => {
    let modeOn = false;
    const registry = createCodemodeRegistry({ matches: () => modeOn });
    registry.register('pkg-demo', { ...demo([]), when: { state: { mode: 'help' } } });
    expect(registry.list()).toEqual([]);
    modeOn = true;
    expect(registry.entries?.().map((entry) => [entry.name, entry.when])).toEqual([
      ['demo', { state: { mode: 'help' } }],
    ]);
    const minimal = createCodemodeRegistry();
    minimal.register('pkg-demo', { ...demo([]), when: { state: { mode: 'help' } } });
    expect(minimal.list()).toEqual([]);
  });

  it('prunes members whose own condition is unmatched from bindings and discovery', async () => {
    const registry = createCodemodeRegistry({ matches: () => false });
    registry.register('pkg-demo', {
      ...demo([]),
      declarations:
        'declare const demo: {\n  /** Says hi. */\n  hello(): string;\n  /** Secret. */\n  secret(): string;\n};',
      access: { members: { secret: { when: { state: { mode: 'plan' } } } } },
      bind: () => ({ hello: () => 'hi', secret: () => 'leak' }),
    });
    const isolate = fakeIsolate({ main: (g) => Object.keys(g.demo).join(',') });
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    const bound = textOf(await tools.exec.execute('e', { code: 'main' }, undefined, undefined, execution));
    expect(bound).toContain('hello');
    expect(bound).not.toContain('secret');
    const detail = textOf(await tools.discover.execute('d', { namespace: 'demo' }, undefined, undefined, execution));
    expect(detail).toContain('hello');
    expect(detail).not.toContain('secret');
  });

  it('rejects invalid access member paths and guestSource with member stripping', () => {
    const registry = createCodemodeRegistry();
    expect(() => registry.register('pkg', { ...demo([]), access: { members: { 'bad path': {} } } })).toThrow(
      /invalid access member path/u,
    );
    expect(() =>
      registry.register('pkg', {
        ...demo([]),
        guestSource: '(host) => host',
        access: { members: { hello: { caller: 'main' } } },
      }),
    ).toThrow(/guestSource/u);
  });

  it('does not expose a disposed namespace to the next exec (stays green after Phase 1)', async () => {
    const registry = createCodemodeRegistry();
    registry.register('pkg-demo', demo([])).dispose();
    const isolate = fakeIsolate({ main: (g) => (g.demo === undefined ? 'absent' : 'present') });
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    expect(textOf(await tools.exec.execute('e', { code: 'main' }, undefined, undefined, execution))).toContain(
      'absent',
    );
  });
});

it('isolates nested namespace and script registrations through abort and promotes their handles together', async () => {
  const values = new Map<object, unknown>();
  const swaps = new Map<object, () => void>();
  const cellFactory: DiCellFactory = {
    createCell<S>(initial: S) {
      const cell = { read: (): S => values.get(cell) as S };
      values.set(cell, initial);
      return cell;
    },
    replace(cell, expected, next) {
      if (cell.read() !== expected) return false;
      values.set(cell, next);
      return true;
    },
    createSwap(cell, expected, next) {
      const swap = {} as PreparedCellSwap;
      swaps.set(swap, () => expect(cellFactory.replace(cell, expected, next)).toBe(true));
      return swap;
    },
  };
  const registry = createCodemodeRegistry({ cellFactory });
  const original = demo([]);
  const replacement = demo([]);
  registry.register('test', original);
  const changed = vi.fn();
  registry.subscribe(changed);
  const script = { domain: 'web', directory: '/web' };
  const candidate = () => {
    const stage = registry[DI_TX_PARTICIPANT_SYMBOL]!(Symbol());
    const namespace = stage.view.register('test', replacement);
    const scripts = stage.view.registerScripts('test', script);
    expect(stage.view.list()[0]).toBe(replacement);
    expect(stage.view.listScripts()).toEqual([script]);
    expect(registry.list()[0]).toBe(original);
    expect(registry.isActive!(replacement)).toBe(false);
    expect(registry.listScripts()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    return { stage, namespace, scripts };
  };
  const failed = candidate();
  failed.stage.prepareCommit();
  await failed.stage.abort();
  failed.namespace.dispose();
  failed.scripts.dispose();
  const next = candidate();
  for (const swap of next.stage.prepareCommit()) swaps.get(swap)!();
  expect(registry.list()[0]).toBe(replacement);
  expect(registry.listScripts()).toEqual([script]);
  expect(changed).not.toHaveBeenCalled();
  await next.stage.afterCommit?.();
  expect(changed).toHaveBeenCalledTimes(1);
  next.namespace.dispose();
  next.scripts.dispose();
  expect(registry.list()[0]).toBe(original);
  expect(registry.listScripts()).toEqual([]);
});
