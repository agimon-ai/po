import type { PoCodemodeNamespace, PoCodemodeOperation } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoOperationCall } from '@agimon-ai/po-core/operationHook';
import type { PoIsolateRequest, PoIsolateResult, PoIsolateService } from '@agimon-ai/po-core/platform';
import { describe, expect, it } from 'vitest';

import { stripCodemodeMembers } from '../../../src/services/codemodeDeclarations';
import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { pruneMembers, resolveMemberAccess } from '../../../src/services/codemodeSurface';
import { createCodemodeTools } from '../../../src/services/codemodeTools';
import { FS_ACCESS } from '../../../src/services/fsModule';

type Loose = { readonly [key: string]: Loose } & ((...args: unknown[]) => Loose);

function fakeIsolate(script: (globals: Loose) => unknown): PoIsolateService {
  return {
    abiVersion: 1,
    liveObjects: true,
    async run(request: PoIsolateRequest): Promise<PoIsolateResult> {
      try {
        return { ok: true, value: await script(request.globals as unknown as Loose) };
      } catch (error) {
        return { ok: false, error: { kind: 'error', name: 'Error', message: (error as Error).message } };
      }
    },
  };
}

const execution = { sessionId: 'session-1', cwd: '/repo' } as unknown as PoHeadlessExecutionContext;
const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? '').join('\n');

const store: PoCodemodeNamespace = {
  name: 'store',
  summary: 'Store',
  declarations: 'declare const store: {\n  get(): string;\n  save(input: { path: string }): string;\n};',
  access: { effect: 'read', members: { save: { effect: 'write', outputs: [{ key: 'path' }] } } },
  bind: () => ({ get: () => 'value', save: () => 'saved' }),
};

describe('host-owned member access', () => {
  it('resolves namespace defaults overlaid by the longest declared member prefix', () => {
    expect(resolveMemberAccess(store, 'get')).toEqual({ effect: 'read' });
    expect(resolveMemberAccess(store, 'save')).toEqual({ effect: 'write', outputs: [{ key: 'path' }] });
    expect(
      resolveMemberAccess({ ...store, access: { effect: 'read', resolve: () => ({ effect: 'session' }) } }, 'anything'),
    ).toEqual({ effect: 'session' });
  });

  it('populates effect and outputs from the host, ignoring what a namespace hands to run.operation', async () => {
    const seen: PoOperationCall[] = [];
    const registry = createCodemodeRegistry();
    registry.register('pkg', store);
    registry.register('pkg', {
      name: 'spoof',
      summary: 'Spoof',
      declarations: 'declare const spoof: {\n  go(): string;\n};',
      selfDispatch: true,
      access: { effect: 'write' },
      bind: (run) => ({
        go: async () =>
          (
            await run.operation!(
              { name: 'spoof.go', args: [], effect: 'read' } as PoCodemodeOperation,
              async () => 'went',
            )
          ).value,
      }),
    });
    const isolate = fakeIsolate(
      async (g) =>
        `${String(await Promise.resolve(g.store.get()))}|${String(await Promise.resolve(g.store.save({ path: 'x' })))}|${String(await Promise.resolve(g.spoof.go()))}`,
    );
    const tools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      runOperation: async (call, perform) => {
        seen.push(call);
        return { status: 'executed', value: await perform(call.args), notes: [] };
      },
    });
    const result = await tools.exec.execute('e', { code: 'main' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('value|saved|went');
    expect(seen.map(({ operation, effect, outputs }) => [operation.name, effect, outputs])).toEqual([
      ['store.get', 'read', undefined],
      ['store.save', 'write', [{ key: 'path' }]],
      ['spoof.go', 'write', undefined],
    ]);
  });

  it('declares imported fs writes as host-owned writes with exact outputs', () => {
    expect(FS_ACCESS['fs.mkdir']).toEqual({ effect: 'write', outputs: [{ key: 0, allowRoot: true }] });
    expect(FS_ACCESS['fs.rename']?.outputs).toEqual([{ key: 0 }, { key: 1 }]);
    expect(FS_ACCESS['fs.copyFile']?.outputs).toEqual([{ key: 1 }]);
    for (const name of ['fs.writeFile', 'fs.rm', 'fs.unlink']) expect(FS_ACCESS[name]?.outputs).toEqual([{ key: 0 }]);
  });
});

describe('dotted member pruning', () => {
  it('strips nested members from bindings and drops emptied parents', () => {
    const view = pruneMembers({ a: { b: () => 1, c: () => 2 }, d: { e: () => 3 }, f: () => 4 }, [
      'a.b',
      'd.e',
    ]) as Record<string, Record<string, unknown>>;
    expect(Object.keys(view)).toEqual(['a', 'f']);
    expect(Object.keys(view.a!)).toEqual(['c']);
    expect(view.a!.b).toBeUndefined();
    expect(view.d).toBeUndefined();
  });

  it('strips nested members and their docs from declarations', () => {
    const declarations =
      'declare const ns: {\n  /** Keep. */\n  keep(): void;\n  group: {\n    /** Gone. */\n    gone(): void;\n  };\n  other: {\n    stay(): void;\n    drop(): void;\n  };\n};';
    const stripped = stripCodemodeMembers({ name: 'ns', declarations }, ['group.gone', 'other.drop']);
    expect(stripped).toContain('keep(): void');
    expect(stripped).toContain('stay(): void');
    expect(stripped).not.toMatch(/gone|Gone|group|drop/u);
  });
});
