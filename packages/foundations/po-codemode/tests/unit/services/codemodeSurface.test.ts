import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoIsolateRequest, PoIsolateResult, PoIsolateService } from '@agimon-ai/po-core/platform';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createCodemodeTools } from '../../../src/services/codemodeTools';
import { createFilesNamespace } from '../../../src/services/filesNamespace';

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

function design(
  bind = vi.fn(() => ({ metadata: () => 'design-ok' })),
  access?: PoCodemodeNamespace['access'],
): PoCodemodeNamespace {
  return {
    ...(access ? { access } : {}),
    name: 'design',
    summary: 'Fake design namespace',
    declarations: 'declare const design: {\n  /** Reads metadata. */\n  metadata(): string;\n};',
    portable: true,
    bind,
  };
}

/** Registers the real po-codemode files namespace plus a portable namespace from another source. */
function setup(access?: PoCodemodeNamespace['access']) {
  const registry = createCodemodeRegistry();
  const designBind = vi.fn(() => ({ metadata: () => 'design-ok' }));
  registry.register('@agimon-ai/po-style-system', design(designBind, access));
  const files = createFilesNamespace(
    registry,
    {
      context: execution,
      isSourceActive: () => true,
      allowsToolCapability: () => true,
      subscribeSelection: () => () => {},
      registerResource: () => ({ dispose() {} }),
      registerToolRestriction: () => ({ dispose() {} }),
    } as unknown as PoHeadlessHostService,
    [],
  );
  files.register('pkg', {
    name: 'read',
    description: 'read',
    parameters: Type.Object({ path: Type.String() }),
    async execute() {
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  });
  files.isolate(true);
  return { registry, designBind };
}

const child = {
  ...execution,
  caller: 'child' as const,
  childCwd: '/child',
  restrictedTools: ['read'],
  childAllows: () => true,
} as unknown as PoHeadlessExecutionContext;

describe('codemode surface projection', () => {
  it('main caller sees every registered namespace including non-po-codemode portable ones', async () => {
    const { registry, designBind } = setup();
    const live = fakeIsolate({ main: (g) => g.design.metadata() });
    const tools = createCodemodeTools({ registry, isolate: () => live });
    const listing = textOf(await tools.discover.execute('d', {}, undefined, undefined, execution));
    expect(listing).toContain('design');
    expect(listing).toContain('files');
    const result = await tools.exec.execute('e', { code: 'main' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('design-ok');
    expect(designBind).toHaveBeenCalled();
  });

  it('bounded child still receives po-codemode files namespace (stays green after Phase 2)', async () => {
    const { registry } = setup();
    const bounded = fakeIsolate({ child: (g) => Object.keys(g.files).join(',') }, false);
    const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), restrictedIsolate: () => bounded });
    const result = await tools.exec.execute('e', { code: 'child' }, undefined, undefined, child);
    expect(textOf(result)).toContain('read');
  });

  describe('declarative child projection', () => {
    const childSafe = { caller: 'any', childScope: 'honors-run-child', effect: 'read' } as const;

    it('keeps denied overloads and private definitions out of all child discovery views', async () => {
      const registry = createCodemodeRegistry();
      registry.register('test', {
        ...design(undefined, childSafe),
        declarations: `interface Visible { title: string }
          interface Private { token: string }
          type Secret = Private[];
          declare const design: { metadata(): Visible; publish(): Secret; publish(id: string): Private; };`,
        bind: () => ({ metadata: () => ({ title: 'demo' }), publish: () => [] }),
      });
      const bounded = fakeIsolate({}, false);
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), restrictedIsolate: () => bounded });
      const restricted = { ...child, childAllowsMember: (name: string) => name !== 'design.publish' };
      const query = { query: 'design' };
      const main = textOf(await tools.discover.execute('d', query, undefined, undefined, execution));
      expect(main).toContain('publish(id: string)');
      expect(main).toContain('interface Private');
      for (const input of [{}, { namespace: 'design' }, query]) {
        const view = textOf(await tools.discover.execute('d', input, undefined, undefined, restricted));
        expect(view).toContain('metadata');
        expect(view).not.toMatch(/publish|Private|Secret|token/u);
        if ('namespace' in input || 'query' in input) expect(view).toContain('interface Visible');
      }
    });
    it('shows a portable child-safe namespace to bounded child discovery', async () => {
      const { registry } = setup(childSafe);
      const bounded = fakeIsolate({}, false);
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), restrictedIsolate: () => bounded });
      const listing = textOf(await tools.discover.execute('d', {}, undefined, undefined, child));
      expect(listing).toContain('files');
      expect(listing).toContain('design');
      const detail = textOf(await tools.discover.execute('d', { namespace: 'design' }, undefined, undefined, child));
      expect(detail).toContain('metadata');
    });

    it('binds a portable child-safe namespace into a bounded child exec', async () => {
      const { registry, designBind } = setup(childSafe);
      const bounded = fakeIsolate({ child: (g) => g.design.metadata() }, false);
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), restrictedIsolate: () => bounded });
      const result = await tools.exec.execute('e', { code: 'child' }, undefined, undefined, child);
      expect(textOf(result)).toContain('design-ok');
      expect(designBind).toHaveBeenCalled();
    });

    it('hides a child-safe namespace when the parent denies the member or effect', async () => {
      const { registry } = setup(childSafe);
      const bounded = fakeIsolate({}, false);
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), restrictedIsolate: () => bounded });
      for (const denied of [
        { ...child, childAllowsMember: () => false },
        { ...child, childAllowsEffect: () => false },
      ] as PoHeadlessExecutionContext[]) {
        const listing = textOf(await tools.discover.execute('d', {}, undefined, undefined, denied));
        expect(listing).not.toContain('design');
      }
    });

    it('hides a portable namespace without access from bounded child discovery', async () => {
      const { registry } = setup();
      const bounded = fakeIsolate({}, false);
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), restrictedIsolate: () => bounded });
      const listing = textOf(await tools.discover.execute('d', {}, undefined, undefined, child));
      expect(listing).toContain('files');
      expect(listing).not.toContain('design');
      const detail = textOf(await tools.discover.execute('d', { namespace: 'design' }, undefined, undefined, child));
      expect(detail).not.toContain('metadata');
    });

    it('does not bind a portable non-po-codemode namespace into a bounded child exec', async () => {
      const { registry, designBind } = setup();
      const bounded = fakeIsolate(
        { child: (g) => (g.design === undefined ? 'design-absent' : 'design-present') },
        false,
      );
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), restrictedIsolate: () => bounded });
      const result = await tools.exec.execute('e', { code: 'child' }, undefined, undefined, child);
      expect(textOf(result)).toContain('design-absent');
      expect(designBind).not.toHaveBeenCalled();
    });
  });
});
