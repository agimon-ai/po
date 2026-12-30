import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { Store } from '@tanstack/store';
import { createContext, createElement, useContext, type ComponentType } from 'react';
import * as React from 'react';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const domServer = 'react-dom/server';
const { renderToStaticMarkup }: { renderToStaticMarkup(node: React.ReactNode): string } = await import(domServer);
const mocks = vi.hoisted(() => ({
  catalog: vi.fn((_owner?: unknown, _mount?: unknown) => ({ templates: [] })),
  resolve: vi.fn(() => ({ screens: { sessions: () => null } })),
}));
vi.mock('@agimon-ai/po-template-advanced/extensions/native', () => ({
  nativePlugin: { host: { nativeTemplates: [{ screens: { sessions: 'bundled-default' } }] } },
}));
vi.mock('@agimon-ai/po-template-elegant/extensions/native', () => ({
  nativePlugin: { host: { nativeTemplates: [{ screens: { session: 'bundled-elegant' } }] } },
}));
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  bindBundledNativeTemplates: vi.fn(),
  bundledNativeTemplate: (id: string) =>
    id === 'po-template-elegant' ? { screens: { sessions: 'bundled-default', session: 'bundled-session' } } : undefined,
  nativeTemplateCatalog: mocks.catalog,
  resolveNativeTemplate: mocks.resolve,
  qualifyHostId: (hostId: string, id: string) => `${hostId}/${id}`,
  subscribeWebPluginRegistry: vi.fn(),
  webPluginRegistryForHost: (hostId: string) => ({
    nativeTemplateCatalog: (mount: unknown) => mocks.catalog(hostId, mount),
  }),
}));
// Exercise choice/routing logic without claiming React rendering evidence.
vi.mock('@tanstack/react-store', () => ({
  useStore: <T>(store: { state: T }, select: (state: T) => unknown) => select(store.state),
}));
vi.mock('react', async () => ({
  ...(await vi.importActual<typeof import('react')>('react')),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

import {
  activateNativeTemplateHost,
  bundledNativeTemplateScreen,
  NativeTemplateBoundary,
  resetNativeTemplateChoice,
  setNativeTemplateChoice,
  useNativeTemplateScreen,
} from '../src/app/nativeTemplate';

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
beforeEach(() => {
  resetNativeTemplateChoice();
  vi.clearAllMocks();
});

describe('host-owned native template choices', () => {
  it('does not replace the focused host choice when another catalog arrives', () => {
    setNativeTemplateChoice({ id: 'a-template', mount: { scope: 'host' } }, a);
    activateNativeTemplateHost(a);
    setNativeTemplateChoice({ id: 'b-template', mount: { scope: 'host' } }, b);
    useNativeTemplateScreen('sessions');
    expect(mocks.catalog).toHaveBeenLastCalledWith(a, { scope: 'host' });
    expect(mocks.resolve).toHaveBeenLastCalledWith([], 'a-template');
    activateNativeTemplateHost(b);
    useNativeTemplateScreen('sessions');
    expect(mocks.resolve).toHaveBeenLastCalledWith([], 'b-template');
  });

  it('uses the explicitly scoped host rather than the active session host', () => {
    setNativeTemplateChoice({ id: 'a-template', mount: { scope: 'host' } }, a);
    setNativeTemplateChoice({ id: 'b-template', mount: { scope: 'host' } }, b);
    activateNativeTemplateHost(a);
    useNativeTemplateScreen('sessions', false, b);
    expect(mocks.catalog).toHaveBeenLastCalledWith(b, { scope: 'host' });
    expect(mocks.resolve).toHaveBeenLastCalledWith([], 'b-template');
    expect(bundledNativeTemplateScreen('sessions')).toBe('bundled-default');
  });

  it('returns the fallback after failure and logs the component stack', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boundary = new NativeTemplateBoundary({ fallback: 'bundled', children: null });
    boundary.state = NativeTemplateBoundary.getDerivedStateFromError();
    boundary.componentDidCatch(new Error('broken'), { componentStack: 'at HostTemplate' });
    expect(boundary.render()).toBe('bundled');
    expect(error).toHaveBeenCalledWith('Native template screen failed:', 'broken', 'at HostTemplate');
    error.mockRestore();
  });

  it('qualifies a workspace template mount within its owning host', () => {
    setNativeTemplateChoice({ mount: { scope: 'workspace', workspaceId: 'same' } }, a);
    activateNativeTemplateHost(a);
    useNativeTemplateScreen('sessions');
    expect(mocks.catalog).toHaveBeenLastCalledWith(a, { scope: 'workspace', workspaceId: `${a}/same` });
  });

  it('forgets one host choice without changing another', () => {
    setNativeTemplateChoice({ id: 'a-template', mount: { scope: 'host' } }, a);
    setNativeTemplateChoice({ id: 'b-template', mount: { scope: 'host' } }, b);
    resetNativeTemplateChoice(b);
    activateNativeTemplateHost(a);
    useNativeTemplateScreen('sessions');
    expect(mocks.resolve).toHaveBeenLastCalledWith([], 'a-template');
    activateNativeTemplateHost(b);
    useNativeTemplateScreen('sessions');
    expect(mocks.resolve).toHaveBeenLastCalledWith([], undefined);
  });

  it('uses the bundled default rather than a last-connected global host', () => {
    setNativeTemplateChoice({ id: 'a-template', mount: { scope: 'host' } }, a);
    activateNativeTemplateHost(undefined);
    expect(useNativeTemplateScreen('sessions')).toBe('bundled-default');
    expect(mocks.catalog).not.toHaveBeenCalled();
  });

  it('draws a session from a list across several computers with the phone default, like the list', () => {
    setNativeTemplateChoice({ id: 'a-template', mount: { scope: 'host' } }, a);
    expect(useNativeTemplateScreen('session', true, a)).toBe('bundled-session');
    expect(mocks.catalog).not.toHaveBeenCalled();
    useNativeTemplateScreen('session', false, a);
    expect(mocks.catalog).toHaveBeenLastCalledWith(a, { scope: 'host' });
  });

  it('forces the bundled global list even when a session focuses a downloaded template', () => {
    setNativeTemplateChoice({ id: 'a-template', mount: { scope: 'host' } }, a);
    activateNativeTemplateHost(a);
    expect(useNativeTemplateScreen('sessions', true)).toBe('bundled-default');
    expect(mocks.catalog).not.toHaveBeenCalled();
  });
});

const boundary = (name: string) =>
  ts.createSourceFile(
    name,
    readFileSync(new URL('../src/app/boundaries/' + name + '.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
function compileApp<T>(source: string, bindings: Record<string, unknown>): T {
  const output = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.None },
  }).outputText;
  return runInNewContext(`(function () { ${output} })()`, bindings) as T;
}

it('composes plugin context above the native-provider boundary', () => {
  const app = boundary('HostPluginProviders');
  const provider = app.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'HostPluginProviders',
  );
  expect(provider).toBeDefined();
  const shared = createContext('missing');
  const NativeProvider = () => createElement('div', null, useContext(shared));
  const PluginProvider = ({ children }: { children?: React.ReactNode }) =>
    createElement(shared.Provider, { value: 'shared' }, children);
  const WithProvider = compileApp<ComponentType<{ children?: React.ReactNode }>>(
    `${provider!.getText(app).replace(/^export /u, '')};return HostPluginProviders;`,
    {
      React,
      useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
      subscribeWebPluginRegistry: () => undefined,
      currentHostProviders: () => [{ pluginId: 'host/plugin', provider: PluginProvider }],
      PoNativeProvider: NativeProvider,
    },
  );
  expect(renderToStaticMarkup(createElement(WithProvider))).toBe('<div>shared</div>');
});

it('prunes forgotten-host text, captures and contexts only after trust loads', () => {
  const app = boundary('RuntimeProvider');
  let effect: ts.ArrowFunction | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(app) === 'useEffect' &&
      node.arguments[0]?.getText(app).includes('const retain =')
    )
      effect = node.arguments[0] as ts.ArrowFunction;
    ts.forEachChild(node, visit);
  };
  visit(app);
  expect(effect).toBeDefined();
  const composer = {
    text: new Store({ 'a/s': 'unsent', 'b/s': 'forgotten' }),
    captures: new Store({ 'a/s': ['photo'], 'b/s': ['private'] }),
    contexts: new Store({ 'a/s': ['file'], 'b/s': ['private'] }),
  };
  const run = (trustLoaded: boolean) =>
    compileApp<() => void>(`return (${effect!.getText(app)});`, {
      composer,
      trustLoaded,
      hostStates: [{ host: { id: 'a' } }],
      splitHostId: (id: string) => ({ hostId: id.split('/')[0] }),
    })();
  run(false);
  expect(composer.text.state['b/s']).toBe('forgotten');
  run(true);
  expect(composer.text.state).toEqual({ 'a/s': 'unsent' });
  expect(composer.captures.state).toEqual({ 'a/s': ['photo'] });
  expect(composer.contexts.state).toEqual({ 'a/s': ['file'] });
});

function hostModulesSdk() {
  const source = ts.createSourceFile(
    'hostModules.ts',
    readFileSync(new URL('../src/services/hostModules/index.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const declarations = source.statements
    .map((node) => node.getText(source))
    .filter((text) =>
      /^(?:export )?(?:const (?:hostMaps|hostOwners|hostLabels)\b|function (?:hostModulesForHost|forgetHostModules|noteHostOwner|hostOwnerKey|ownComputerRuntimes)\b)/u.test(
        text,
      ),
    )
    .map((text) => text.replace(/^export /u, ''))
    .join('\n');
  const hub = vi.fn((host: string) => ({ invokeServerMethod: (call: unknown) => ({ host, call }) }));
  type Runtimes = { hostId: string; hostLabel?: string; runtime: { invokeServerMethod(call: unknown): unknown } }[];
  const sdk = compileApp<{
    hostModulesForHost(host: string, signer: string): Record<string, { ownComputerRuntimes?: () => Runtimes }>;
    forgetHostModules(host: string): void;
    noteHostOwner(host: string, person: { issuer: string; subject: string } | undefined, hostLabel?: string): void;
    ownComputerRuntimes(host: string): Runtimes;
  }>(`${declarations};return {hostModulesForHost,forgetHostModules,noteHostOwner,ownComputerRuntimes};`, {
    modules: {},
    nativeCore: {},
    apiTransportForHost: (host: string) => ({ host }),
    transportForHost: () => undefined,
    calendarTargetsForSession: () => undefined,
    hubTransportForHost: hub,
    qualifyHostId: (host: string, id: string) => `${host}/${id}`,
    localHostId: (_host: string, id: string) => id,
  });
  return { sdk, hub };
}

it('labels each own computer with its display name for the shared Home queue', () => {
  const { sdk } = hostModulesSdk();
  const me = { issuer: 'https://id', subject: 'me' };
  sdk.noteHostOwner('a', me, 'Studio Mac');
  sdk.noteHostOwner('b', me);
  const labels = () =>
    Object.fromEntries(sdk.ownComputerRuntimes('a').map(({ hostId, hostLabel }) => [hostId, hostLabel]));
  expect(labels()).toEqual({ a: 'Studio Mac', b: undefined });
  sdk.noteHostOwner('a', me, '');
  expect(labels()).toEqual({ a: undefined, b: undefined });
  sdk.noteHostOwner('a', me, 'Laptop');
  sdk.forgetHostModules('a');
  sdk.noteHostOwner('a', me);
  expect(labels().a).toBeUndefined();
});

it('keeps host capabilities stable per signer and invalidates them on forget', () => {
  const { sdk } = hostModulesSdk();
  const first = sdk.hostModulesForHost('a', 'signer-one');
  const other = sdk.hostModulesForHost('b', 'signer-one');
  expect(sdk.hostModulesForHost('a', 'signer-one')).toBe(first);
  expect(sdk.hostModulesForHost('a', 'signer-two')).not.toBe(first);
  expect(other).not.toBe(first);
  sdk.forgetHostModules('a');
  expect(sdk.hostModulesForHost('a', 'signer-one')).not.toBe(first);
  expect(sdk.hostModulesForHost('b', 'signer-one')).toBe(other);
});

it("offers a composition hub methods only on its own owner's computers", () => {
  const { sdk, hub } = hostModulesSdk();
  const me = { issuer: 'https://id', subject: 'me' };
  sdk.noteHostOwner('a', me);
  sdk.noteHostOwner('b', me);
  sdk.noteHostOwner('friend', { issuer: 'https://id', subject: 'friend' });
  sdk.noteHostOwner('unlinked', undefined);
  const ids = (host: string) => sdk.ownComputerRuntimes(host).map(({ hostId }) => hostId);
  expect(ids('a')).toEqual(['a', 'b']);
  expect(ids('friend')).toEqual(['friend']);
  // With two people on the phone, an unlinked computer belongs to neither.
  expect(ids('unlinked')).toEqual(['unlinked']);
  sdk.forgetHostModules('friend');
  // With one person left, it joins that person, as Space groups it.
  expect(ids('a')).toEqual(['a', 'b', 'unlinked']);
  const shell = sdk.hostModulesForHost('a', 'signer')['@agimon-ai/po-core/native']!;
  const [, b] = shell.ownComputerRuntimes!();
  expect(b!.runtime.invokeServerMethod('call')).toEqual({ host: 'b', call: 'call' });
  expect(hub).toHaveBeenCalledWith('b');
  // Relinked to someone else after the list was read: refused at call time.
  sdk.noteHostOwner('b', { issuer: 'https://id', subject: 'friend' });
  return expect(b!.runtime.invokeServerMethod('call')).rejects.toThrow('another person');
});
