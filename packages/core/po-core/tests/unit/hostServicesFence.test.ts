import { expect, it } from 'vitest';

import type { PoApiContext } from '../../src/schemas/packageApi';
import type { PoServerHostService } from '../../src/schemas/serverPlugin';
import { exposeSessionService, workflowContext } from '../../src/server/exposeSessionService';
import { fenceServerHost } from '../../src/server/serverScopeDependency';
import { fenceHostContext, PeerProfileLease } from '../../src/services/hostServices/fence';

it('lets retired cleanup read inert identifiers and the home but no capabilities', () => {
  let open = true;
  const context = {
    scope: 'host',
    workspaceId: 'w1',
    homeDirectory: '/home/po',
    hubToken: 'secret',
    onNotice: () => undefined,
  } as unknown as PoApiContext;
  const fenced = fenceHostContext(context, () => open);
  expect(Object.getPrototypeOf(fenced)).toBeNull();
  expect(Object.isExtensible(fenced)).toBe(false);
  expect('constructor' in fenced).toBe(false);
  const onNotice = fenced.onNotice;
  open = false;
  expect(fenced.homeDirectory).toBe('/home/po');
  expect(fenced.workspaceId).toBe('w1');
  expect(fenced.scope).toBe('host');
  expect(() => fenced.hubToken).toThrow('Host activation ended.');
  expect(() => fenced.onNotice).toThrow('Host activation ended.');
  expect(() => onNotice('late')).toThrow('Host activation ended.');
});

function generation(read: () => PoApiContext, open = () => true) {
  return fenceServerHost(
    {
      scope: 'session',
      get context() {
        return read();
      },
    } as PoServerHostService,
    {
      open,
      profiles: new PeerProfileLease(),
      ledger: undefined,
      onMethod: () => undefined,
      onChannel: () => undefined,
    },
  );
}

it('counts stable and workflow reads, accessor identities and method wrappers', () => {
  const source = {
    onNotice: () => undefined,
    sessionService: exposeSessionService({} as NonNullable<PoApiContext['sessionService']>, 's', {
      resolveLaunchGrants: () => undefined,
    }),
  } as unknown as PoApiContext;
  const counts = [false, true].map((workflow) => {
    const upstream: PoApiContext[] = [];
    const host = generation(() => {
      const value = workflow ? workflowContext(source) : source;
      upstream.push(value);
      return value;
    });
    const views = Array.from({ length: 8 }, () => host.context);
    return [
      upstream.length,
      new Set(upstream).size,
      new Set(views).size,
      new Set(views.map((view) => Object.getOwnPropertyDescriptor(view, 'onNotice')?.get)).size,
      new Set(views.map((view) => view.onNotice)).size,
    ];
  });
  expect(counts).toEqual([
    [8, 1, 1, 1, 1],
    [8, 8, 8, 1, 8],
  ]);
});

it('rechecks optional keys, enumerability, inert values and method identity within a generation', () => {
  let live = true;
  const source: { workspaceId: string; optional?: number; read: () => number } = {
    workspaceId: 'one',
    optional: 1,
    read: () => 1,
  };
  const host = generation(
    () => source as unknown as PoApiContext,
    () => live,
  );
  const first = host.context as unknown as typeof source;
  const saved = first.read;
  source.read = () => 2;
  expect(first.read()).toBe(2);
  expect(saved()).toBe(1);
  delete source.optional;
  expect('optional' in host.context).toBe(false);
  Object.defineProperty(source, 'read', { enumerable: false });
  expect(Object.keys(host.context)).toEqual(['workspaceId']);
  source.workspaceId = 'two';
  const last = host.context;
  live = false;
  expect(last.workspaceId).toBe('two');
  expect(() => saved()).toThrow('Host activation ended.');
});

it('keeps inherited reads tied to the parent generation and rejects transplanted getters', () => {
  let open = true;
  const parent = fenceHostContext({ onNotice: () => undefined } as unknown as PoApiContext, () => open);
  const child = Object.create(parent) as PoApiContext;
  const saved = child.onNotice;
  expect(saved).toBe(parent.onNotice);
  const copy = Object.defineProperty({}, 'onNotice', Object.getOwnPropertyDescriptor(parent, 'onNotice')!);
  expect(() => Reflect.get(copy, 'onNotice')).toThrow('Invalid host receiver.');
  open = false;
  expect(() => child.onNotice).toThrow('Host activation ended.');
  expect(() => saved('late')).toThrow('Host activation ended.');
});
