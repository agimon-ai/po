import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Data, Effect } from 'effect';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createPoPluginRegistry, definePoPluginMethod } from '../../../src/exports/pluginProtocol';
import {
  asContribution,
  defineHook,
  defineMethod,
  defineRoot,
  defineRoute,
  defineService,
} from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin, type PoEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import { PoHeadlessHost, type PoHeadlessHook, type PoHeadlessHostService } from '../../../src/schemas/headless';
import {
  PO_FS_CONTRACT,
  PO_ISOLATE_CONTRACT,
  PO_SESSION_STORAGE_CONTRACT,
  PO_SHELL_CONTRACT,
  PO_SQLITE_CONTRACT,
} from '../../../src/schemas/hostServiceContracts';
import type { PoApi, PoApiContext } from '../../../src/schemas/packageApi';
import type { PoPlatform } from '../../../src/schemas/platform';
import { defineServerMethod, PO_SERVER_HOST_CONTRACT } from '../../../src/schemas/serverPlugin';
import { defineServerEvent, defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from '../../../src/schemas/serverScope';
import {
  loadServerPackages,
  selectedServerProviderOverrides,
  verifiedStorageImport,
  type LoadedServerPackage,
} from '../../../src/server/serverPackages';
import {
  PoServerScope,
  type PoServerPackageFailure,
  type PoServerPackageSettledReport,
} from '../../../src/server/serverScope';
import { DEFAULT_PROBATION } from '../../../src/server/serverScopeProbation';
import { registerBuildSource } from '../../../src/server/serverScopeShare';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

class TestFailure extends Data.TaggedError('TestFailure')<{ readonly message: string }> {}

type Apply = NonNullable<Parameters<typeof scopePlugin>[1]>;
const noop = (): void => undefined;

function hostFor(
  scope: 'session' | 'workspace' | 'host' = 'session',
  onNotice: (message: string) => void = vi.fn(),
  pluginRegistry?: ReturnType<typeof createPoPluginRegistry>,
) {
  const context: PoApiContext = {
    scope,
    ...(scope === 'workspace' ? { workspaceId: 'workspace-1' } : {}),
    ...(scope === 'session' ? { sessionId: 'session-1', workspaceId: 'workspace-1' } : {}),
    cwd: '/repo',
    onNotice,
  };
  return createPoServerHost({
    scope,
    context,
    ...(pluginRegistry ? { pluginRegistry } : {}),
  });
}

/** A scope of the host's level with the host and platform services published, as owners serve it. */
async function served(host = hostFor(), platform: PoPlatform = createNodePlatform()) {
  const scope = await PoServerScope.open(host.scope);
  await scope.serve({ host, platform });
  return scope;
}

function apiNamed(basePath: string, close: () => void = () => undefined): PoApi {
  return {
    basePath,
    start: () => ({ fetch: () => new Response(basePath), close }),
  };
}

function pluginRegistering(basePath: string): PoEffectServerPlugin {
  return scopePlugin(basePath, (_scope, host) => {
    const registration = host.registerApi(apiNamed(basePath));
    return () => registration.dispose();
  });
}

function loaded(
  packageName: string,
  plugin: Apply | PoEffectServerPlugin,
  required = false,
  options: Parameters<typeof scopePlugin>[2] = {},
): LoadedServerPackage {
  return {
    declaration: {
      packageName,
      entry: './src/exports/extensions/server.ts',
      module: `./${packageName}.mjs`,
      scopes: ['session'],
      owners: [{ preset: 'coding', layer: 'tools' }],
      required,
    },
    plugin: typeof plugin === 'function' ? scopePlugin(packageName, plugin, options) : plugin,
  };
}

describe('PoServerScope.install', () => {
  it('rejects retained candidates before applying them without a gated host', async () => {
    const host = hostFor();
    const scope = await served(host);
    const apply = vi.fn();
    try {
      await expect(scope.install([{ ...loaded('retained', apply), retained: true }])).rejects.toThrow(
        'require a gated headless host',
      );
      expect(apply).not.toHaveBeenCalled();
      expect(host.mounted()).toEqual([]);
    } finally {
      await scope.dispose();
      host.dispose();
    }
  });

  it('defers an unselected retained root until a selection admits it', async () => {
    const host = hostFor();
    const scope = await served(host);
    await scope.bind(PoHeadlessHost, {
      forOwner() {
        return this;
      },
    } as never);
    const apply = vi.fn().mockImplementationOnce(() => {
      throw new Error('transient');
    });
    const tools = { preset: 'coding', activeLayers: ['tools'] };
    try {
      const candidate = {
        ...loaded('mode-root', apply),
        retained: true as const,
        initiallyEligible: false,
      };
      await expect(scope.install([candidate])).resolves.toEqual([]);
      expect(apply).not.toHaveBeenCalled();
      expect(scope.installDeferred({ preset: 'coding', activeLayers: [] })).toBeUndefined();
      // A failed mount waits again and the next admitting selection retries it.
      await expect(scope.installDeferred(tools)).resolves.toEqual([]);
      await expect(scope.installDeferred(tools)).resolves.toEqual(['mode-root']);
      expect(apply).toHaveBeenCalledTimes(2);
      expect(scope.installDeferred(tools)).toBeUndefined();
      // Uninstalling a root still waiting drops it before a queued selection can mount it.
      await scope.install([
        {
          ...loaded('later', vi.fn<() => void>()),
          retained: true as const,
          initiallyEligible: false,
        },
      ]);
      const uninstalled = scope.uninstall(['later']);
      await expect(scope.installDeferred(tools)).resolves.toEqual(['mode-root']);
      await uninstalled;
    } finally {
      await scope.dispose();
      host.dispose();
    }
  });
  it('uninstalls only the named packages, disposing them and keeping the rest', async () => {
    const host = hostFor();
    const scope = await served(host);
    try {
      await scope.install([loaded('kept', pluginRegistering('kept')), loaded('gone', pluginRegistering('gone'))]);
      expect(host.mounted()).toEqual(['kept', 'gone']);
      await expect(scope.uninstall(['gone', 'unknown'])).resolves.toEqual(['kept']);
      expect(host.mounted()).toEqual(['kept']);
    } finally {
      await scope.dispose();
      host.dispose();
    }
    await expect(scope.uninstall(['kept'])).rejects.toThrow('disposed');
  });
  it('ignores an absent generated resource contribution', async () => {
    const host = hostFor();
    const registerResource = vi.fn(() => ({ dispose: vi.fn() }));
    const scope = await served(host);
    await scope.bind(PoHeadlessHost, {
      registerResource,
      forOwner() {
        return this;
      },
    } as unknown as PoHeadlessHostService);
    // An optional file that declares nothing builds `undefined`, which joins its field as nothing.
    const plugin = defineEffectServerPlugin({
      name: 'optional-resource',
      session: {
        roots: [],
        contributions: { resources: [asContribution(undefined)] },
      },
    });

    try {
      expect(await scope.install([plugin])).toEqual(['optional-resource']);
      expect(registerResource).not.toHaveBeenCalled();
    } finally {
      await scope.dispose();
      host.dispose();
    }
  });

  it('leaves the mount table complete once it resolves', async () => {
    const host = hostFor();
    const scope = await served(host);

    await scope.install([pluginRegistering('runner'), pluginRegistering('voice-media')]);

    expect(host.mounted()).toEqual(['runner', 'voice-media']);
    await scope.dispose();
  });

  it('unwinds every package registration when the scope disposes', async () => {
    const host = hostFor();
    const scope = await served(host);
    await scope.install([pluginRegistering('runner')]);

    await scope.dispose();

    expect(host.mounted()).toEqual([]);
  });

  it('reports a package whose apply throws and keeps installing the rest', async () => {
    const notices: string[] = [];
    const reports: PoServerPackageSettledReport[] = [];
    const host = hostFor();
    const scope = await served(host);
    const broken = scopePlugin('broken', () => {
      throw new Error('bad package');
    });

    const installed = await scope.install([broken, pluginRegistering('runner')], {
      onNotice: (message) => notices.push(message),
      onPackageSettled: (report) => reports.push(report),
    });

    expect(installed).toEqual(['runner']);
    expect(host.mounted()).toEqual(['runner']);
    expect(notices).toEqual(["server package 'broken' did not install (bad package)"]);
    expect(reports.map((report) => report.outcome)).toEqual(['failed', 'installed']);
    await scope.dispose();
  });

  it('abandons a package whose apply never settles, keeps installing the rest and bounds teardown', async () => {
    const notices: string[] = [];
    const reports: PoServerPackageSettledReport[] = [];
    const host = hostFor();
    const scope = await served(host);
    const hanging = loaded('hanging', () => new Promise<never>(() => {}));

    await scope.install([hanging, pluginRegistering('runner')], {
      onNotice: (message) => notices.push(message),
      onPackageSettled: (report) => reports.push(report),
      factoryTimeoutMs: 20,
    });

    expect(host.mounted()).toEqual(['runner']);
    expect(notices).toEqual([
      "server package 'hanging' did not install (server package 'hanging' apply timed out after 20 ms)",
    ]);
    expect(reports[0]).toMatchObject({
      packageName: 'hanging',
      outcome: 'timed_out',
    });
    expect(reports[0]?.durationMs).toBeGreaterThanOrEqual(15);
    expect(reports[1]).toMatchObject({ outcome: 'installed' });
    const startedAt = Date.now();
    await scope.dispose();
    // Teardown waits no longer than the bound the abandoned apply overran.
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(host.mounted()).toEqual([]);
  });

  it('rejects a required package when its API cannot start', async () => {
    const host = hostFor();
    const scope = await served(host);
    const required = loaded(
      'required-unavailable',
      defineEffectServerPlugin({
        name: 'required-unavailable',
        session: {
          roots: [],
          contributions: {
            api: [
              defineRoute({
                basePath: 'unavailable',
                start() {
                  throw new Error('no socket');
                },
              }),
            ],
          },
        },
      }),
      true,
    );

    await expect(scope.install([required])).rejects.toThrow("server package 'required-unavailable' did not install");
    expect(host.mounted()).toEqual([]);
    await scope.dispose();
  });

  it('cleans up an optional package API when apply throws after registering it', async () => {
    const notices: string[] = [];
    const close = vi.fn();
    const host = hostFor();
    const scope = await served(host);
    // A root owns what it registers through a finalizer, so a failure after registering still unwinds it.
    const optional = loaded(
      'optional-leaked',
      defineEffectServerPlugin({
        name: 'optional-leaked',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                const server = yield* PO_SERVER_HOST_CONTRACT;
                const registration = server.registerApi(apiNamed('leaked', close));
                yield* Effect.addFinalizer(() => Effect.sync(() => registration.dispose()));
                return yield* Effect.die(new Error('bad after registration'));
              }),
            ),
          ],
          contributions: {},
        },
      }),
    );

    await scope.install([optional, pluginRegistering('healthy')], {
      onNotice: (message) => notices.push(message),
    });

    expect(host.mounted()).toEqual(['healthy']);
    expect(notices).toEqual(["server package 'optional-leaked' did not install (bad after registration)"]);
    expect(close).toHaveBeenCalledTimes(1);
    await scope.dispose();
    expect(close).toHaveBeenCalledTimes(1);
    expect(host.mounted()).toEqual([]);
  });

  it('attributes optional bundle failures and disposes the failed fiber', async () => {
    const notices: string[] = [];
    const cleanup = vi.fn();
    const host = hostFor();
    const scope = await served(host);
    const optional = loaded(
      'optional-broken',
      defineEffectServerPlugin({
        name: 'optional-broken',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Effect.sync(cleanup));
                return yield* Effect.die(new Error('bad optional package'));
              }),
            ),
          ],
          contributions: {},
        },
      }),
    );

    await scope.install([optional, pluginRegistering('healthy')], {
      onNotice: (message) => notices.push(message),
    });

    expect(host.mounted()).toEqual(['healthy']);
    expect(notices).toEqual(["server package 'optional-broken' did not install (bad optional package)"]);
    expect(cleanup).toHaveBeenCalledTimes(1);

    await scope.dispose();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('reports each failed package and whether its previous build still runs', async () => {
    const host = hostFor();
    const scope = await served(host);
    await scope.install([pluginRegistering('replaced')]);
    const failures: PoServerPackageFailure[] = [];
    const broken = (name: string) =>
      loaded(name, () => {
        throw new Error(`bad ${name}`);
      });

    await scope.install([broken('replaced'), broken('fresh')], {
      onNotice: () => undefined,
      onPackageFailed: (failure) => failures.push(failure),
    });

    expect(failures).toEqual([
      { packageName: 'replaced', reason: 'bad replaced', previous: 'restored' },
      { packageName: 'fresh', reason: 'bad fresh', previous: 'none' },
    ]);
    expect(host.mounted()).toEqual(['replaced']);
    await scope.dispose();
  });

  it('rejects a required bundle failure and leaves what installed to the scope owner', async () => {
    const cleanup = vi.fn();
    const host = hostFor();
    const scope = await served(host);
    const required = loaded(
      'required-broken',
      defineEffectServerPlugin({
        name: 'required-broken',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Effect.sync(cleanup));
                return yield* Effect.die(new Error('bad required package'));
              }),
            ),
          ],
          contributions: {},
        },
      }),
      true,
    );

    await expect(scope.install([pluginRegistering('healthy'), required])).rejects.toThrow(
      "server package 'required-broken' did not install (bad required package)",
    );

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(host.mounted()).toEqual(['healthy']);
    await scope.dispose();
    expect(host.mounted()).toEqual([]);
  });

  it('keeps the previous build of a required package live when its two-phase reload fails', async () => {
    const scope = await served(hostFor());
    let installs = 0;
    const initial = loaded('required-flaky', () => void (installs += 1), true);
    const brokenReload = loaded(
      'required-flaky',
      () => {
        throw new Error('reload failed');
      },
      true,
    );
    const failures: PoServerPackageFailure[] = [];
    await scope.install([initial]);
    // The candidate failed beside the running build, which never stopped: nothing is remounted and nothing throws.
    await expect(
      scope.install([brokenReload], {
        onNotice: () => undefined,
        onPackageFailed: (failure) => failures.push(failure),
      }),
    ).resolves.toEqual(['required-flaky']);
    expect(installs).toBe(1);
    expect(failures).toEqual([{ packageName: 'required-flaky', reason: 'reload failed', previous: 'restored' }]);
    await scope.dispose();
  });

  it('rejects when a required package fails a stop-first reload and its previous build cannot be restored', async () => {
    const host = hostFor();
    const scope = await served(host);
    let installs = 0;
    const initial = loaded(
      'required-flaky',
      () => {
        installs += 1;
        if (installs > 1) throw new Error('restore failed');
      },
      true,
    );
    const brokenReload = loaded(
      'required-flaky',
      () => {
        throw new Error('reload failed');
      },
      true,
    );
    const failures: PoServerPackageFailure[] = [];

    await scope.install([initial]);
    await expect(
      scope.install([brokenReload], {
        swap: 'replace',
        onNotice: () => undefined,
        onPackageFailed: (failure) => failures.push(failure),
      }),
    ).rejects.toThrow(
      "server package 'required-flaky' did not install (reload failed); its previous build could not be restored (restore failed)",
    );

    expect(failures).toEqual([
      {
        packageName: 'required-flaky',
        reason: 'reload failed',
        previous: 'lost',
        rollbackReason: 'restore failed',
      },
    ]);
    await scope.dispose();
  });

  it('disposes successful bundle packages in reverse install order', async () => {
    const events: string[] = [];
    const scope = await served();
    await scope.install([
      loaded('first', () => {
        events.push('apply:first');
        return () => void events.push('dispose:first');
      }),
      loaded('second', () => {
        events.push('apply:second');
        return () => void events.push('dispose:second');
      }),
    ]);

    expect(events).toEqual(['apply:first', 'apply:second']);
    await scope.dispose();
    await scope.dispose();
    expect(events).toEqual(['apply:first', 'apply:second', 'dispose:second', 'dispose:first']);
  });
});

describe('selected native provider metadata', () => {
  it('only calls admitted session packages with their admitted environment', () => {
    const environment = { BROKER: 'session-a' };
    const selected = vi.fn(() => [{ name: 'test', baseUrl: 'http://session-a' }]);
    const hidden = vi.fn(() => [{ name: 'test', baseUrl: 'http://hidden' }]);
    const global = loaded('host', noop, false, { providerOverrides: hidden });
    const globalOnly = {
      ...global,
      declaration: { ...global.declaration, scopes: ['host' as const] },
    };
    expect(
      selectedServerProviderOverrides(
        [
          loaded('selected', noop, false, { providerOverrides: selected }),
          {
            ...loaded('hidden', noop, false, { providerOverrides: hidden }),
            initiallyEligible: false,
          },
          globalOnly,
        ],
        environment,
      ),
    ).toEqual([{ name: 'test', baseUrl: 'http://session-a' }]);
    expect(selected).toHaveBeenCalledExactlyOnceWith({ environment });
    expect(hidden).not.toHaveBeenCalled();
    expect(selectedServerProviderOverrides([], environment)).toEqual([]);
  });

  it('skips one package whose overrides throw or are malformed, unless that package is required', () => {
    const notices: string[] = [];
    const good = { name: 'good', baseUrl: 'https://good' };
    const packages = [
      loaded('throws', noop, false, {
        providerOverrides: () => {
          throw new Error('boom');
        },
      }),
      loaded('creds', noop, false, {
        providerOverrides: () => [{ name: 'x', baseUrl: 'https://u:p@host' }],
      }),
      loaded('good', noop, false, { providerOverrides: () => [good] }),
    ];
    expect(selectedServerProviderOverrides(packages, {}, (message) => notices.push(message))).toEqual([good]);
    expect(notices).toEqual([
      "Server package 'throws' provider overrides were skipped (boom)",
      "Server package 'creds' provider overrides were skipped (invalid provider base URL)",
    ]);
    const required = loaded('core', noop, true, {
      providerOverrides: () => {
        throw new Error('boom');
      },
    });
    expect(() => selectedServerProviderOverrides([required], {})).toThrow("Server package 'core' provider");
  });
});

describe('outer package roots', () => {
  it('disposes a leased host root even when another of its finalizers fails', async () => {
    const events: string[] = [];
    const root = defineRoot(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => void events.push('dispose')));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            events.push('stop');
            throw new Error('stop failed');
          }),
        );
      }),
    );
    const plugin = defineEffectServerPlugin({
      name: 'failing-shared-root',
      host: { roots: [root], contributions: {} },
      session: { roots: [], contributions: {} },
    });
    const globalHost = hostFor('host');
    const global = await served(globalHost);
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    try {
      await global.install([plugin]);
      await session.serve({
        host: sessionHost,
        platform: createNodePlatform(),
      });
      await session.install([plugin]);
      await global.install([
        defineEffectServerPlugin({
          name: 'failing-shared-root',
          host: { roots: [], contributions: {} },
        }),
      ]);
      // The session still leases the old host root.
      expect(events).toEqual([]);
      // The failing finalizer does not reject disposal; the remaining finalizers still run.
      await session.dispose();
      expect(events).toEqual(['stop', 'dispose']);
    } finally {
      await global.dispose();
      globalHost.dispose();
      sessionHost.dispose();
    }
  });

  it('lets a running session keep the outer root it mounted with until it closes, across a reload', async () => {
    const events: string[] = [];
    // Shaped as po-build generates it: a host root, and a session surface that reads it.
    const build = (version: string): PoEffectServerPlugin => {
      const rootGlobal = defineRoot(
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`build ${version}`);
            return { version };
          }),
          () => Effect.sync(() => void events.push(`dispose ${version}`)),
        ),
      );
      const rootSession = defineRoot(
        Effect.gen(function* () {
          const scopeGlobal = yield* rootGlobal.tag;
          events.push(`session uses ${scopeGlobal.version}`);
        }),
      );
      return defineEffectServerPlugin({
        name: 'shared',
        host: { roots: [rootGlobal], contributions: {} },
        session: { roots: [rootSession], contributions: {} },
      });
    };
    const globalHost = hostFor('host');
    const global = await served(globalHost);
    const sessions: {
      scope: PoServerScope;
      host: ReturnType<typeof hostFor>;
    }[] = [];
    const openSession = async (plugin: PoEffectServerPlugin) => {
      const host = hostFor('session');
      const scope = await PoServerScope.open('session', global);
      await scope.serve({ host, platform: createNodePlatform() });
      await scope.install([plugin]);
      sessions.push({ scope, host });
      return scope;
    };
    try {
      const v1 = build('v1');
      await global.install([v1]);
      const first = await openSession(v1);
      expect(events).toEqual(['build v1', 'session uses v1']);

      // The global level reloads: it builds v2 for itself, and the running session keeps v1.
      const v2 = build('v2');
      await global.install([v2]);
      expect(events).toEqual(['build v1', 'session uses v1', 'build v2']);
      await openSession(v2);
      expect(events.at(-1)).toBe('session uses v2');

      // v1 goes once its last user closes, and v2 with its level.
      await first.dispose();
      expect(events.at(-1)).toBe('dispose v1');
      await global.dispose();
      expect(events.at(-1)).toBe('dispose v2');
    } finally {
      await global.dispose();
      globalHost.dispose();
      for (const { host } of sessions) host.dispose();
    }
  });

  it('bounds cleanups and listeners across 1,000 overlapping reloads', async () => {
    const name = 'reload-stress';
    const probe = defineServerEvent<void>('reload-probe');
    let active = 0;
    let deliveries = 0;
    const build = (broken = false) =>
      loaded(
        name,
        (scope) => {
          active++;
          scope.own(() => {
            active--;
          });
          scope.on(probe, () => {
            deliveries++;
          });
          if (broken) throw new Error('forced mount failure');
        },
        false,
        { level: ['host', 'session'] },
      );
    const host = hostFor('host');
    const childHost = hostFor();
    const hostScope = await served(host);
    const child = await PoServerScope.open('session', hostScope);
    const stable = build();
    const failures: PoServerPackageFailure[] = [];
    const options = { onPackageFailed: (failure: PoServerPackageFailure) => failures.push(failure), onNotice: noop };
    try {
      await child.serve({ host: childHost, platform: createNodePlatform() });
      await hostScope.install([stable]);
      const baseline = hostScope['serveCleanups'].length;
      for (let i = 0; i < 500; i++) {
        const next = build();
        await child.install([next], options);
        expect(child['installed'].get(name)?.plugin).toBe(stable.plugin);
        await Promise.all([hostScope.reload([build(true)], options), hostScope.reload([next], options)]);
        expect(failures.shift()).toMatchObject({ reason: 'forced mount failure', previous: 'restored' });
        expect(hostScope['installed'].get(name)?.plugin).toBe(next.plugin);
        hostScope['probation'].record({ packageName: name, kind: 'defect' });
        await hostScope.install([], options);
        expect(failures.shift()).toMatchObject({ stage: 'runtime', previous: 'restored' });
        expect(hostScope['installed'].get(name)?.plugin).toBe(stable.plugin);
        // Confirm the restored generation before the next replacement.
        for (let call = 0; call < DEFAULT_PROBATION.graduateAfter; call++)
          hostScope['probation'].record({ packageName: name, kind: 'success' });
        expect(hostScope.lifecycleCounts().probation).toBe(0);
        await child.uninstall([name]);
        expect(hostScope['serveCleanups']).toHaveLength(baseline);
        expect(active).toBe(1);
        hostScope.broadcast(probe, undefined);
        expect(deliveries).toBe(i + 1);
      }
      await hostScope.uninstall([name]);
      hostScope.broadcast(probe, undefined);
      expect(deliveries).toBe(500);
      expect(active).toBe(0);
      expect(failures).toEqual([]);
    } finally {
      await child.dispose();
      await hostScope.dispose();
      childHost.dispose();
      host.dispose();
    }
    expect(hostScope['serveCleanups']).toHaveLength(0);
  }, 60_000);

  it('attributes repeated borrowing by build pair and root without suppressing install callbacks', async () => {
    const name = 'mixed-build';
    const make = () => loaded(name, scopePlugin(name, noop, { level: ['host', 'session'] }));
    const a = make();
    const b = make();
    const record = vi.fn();
    const ancestorBuild = registerBuildSource(
      a.declaration,
      a.plugin,
      { rootFingerprint: 'outer', urlFingerprint: 'first', watchGeneration: 1 },
      record,
    );
    const host = hostFor('host');
    const parent = await served(host);
    const onPackageBorrowed = vi.fn();
    const onNotice = vi.fn();
    try {
      await parent.install([a]);
      for (const rootFingerprint of ['a'.repeat(32), 'a'.repeat(32), 'b'.repeat(32)]) {
        const childHost = hostFor();
        const child = await PoServerScope.open('session', parent);
        const declaration = { ...b.declaration };
        registerBuildSource(
          declaration,
          b.plugin,
          { rootFingerprint, urlFingerprint: 'second', watchGeneration: 2 },
          record,
        );
        try {
          await child.serve({ host: childHost, platform: createNodePlatform() });
          await child.install([{ ...b, declaration }], { onPackageBorrowed, onNotice });
          expect(child['installed'].get(name)?.plugin).toBe(a.plugin);
        } finally {
          await child.dispose();
          childHost.dispose();
        }
      }
      expect(onPackageBorrowed).toHaveBeenCalledTimes(3);
      expect(onNotice.mock.calls.filter(([message]) => message.includes('instead of'))).toHaveLength(2);
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Root: ' + 'b'.repeat(32)));
      expect(record.mock.calls.map(([fields]) => fields.repeatCount)).toEqual([0, 1, 0]);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'borrowed',
          ancestorBuild,
          ancestorRoot: 'outer',
          ancestorUrl: 'first',
          ancestorGeneration: 1,
        }),
      );
    } finally {
      await parent.dispose();
      host.dispose();
    }
  });

  it.each(['verified', 'unverified', 'absent'])('borrows the %s ancestor declaration until upgrade', async (source) => {
    const name = 'borrowed-package';
    const build = async (version: string, trusted: boolean) => {
      const plugin = scopePlugin(name, noop, { level: ['host', 'session'] });
      const entry = { ...loaded(name, plugin).declaration, url: `file:///${version}`, contentRevision: version };
      const result = await loadServerPackages('session', {
        entries: [entry],
        preset: 'coding',
        activeLayers: ['tools'],
        trustedStorageSources: new Map(trusted ? [[name, entry]] : []),
        importer: async () => ({ default: plugin }),
      });
      return result.packages[0]!;
    };
    const a = await build('A', source === 'verified');
    const b = await build('B', source !== 'verified');
    const host = hostFor('host');
    const childHost = hostFor();
    const parent = await served(host);
    const child = await PoServerScope.open('session', parent);
    const onPackageBorrowed = vi.fn();
    const onPackageFailed = vi.fn();
    const options = { onPackageBorrowed, onPackageFailed, onNotice: vi.fn() };
    try {
      await child.serve({ host: childHost, platform: createNodePlatform() });
      await parent.install([source === 'absent' ? a.plugin : a], options);
      await child.install([b], options);
      expect(onPackageFailed).not.toHaveBeenCalled();
      expect(onPackageBorrowed).toHaveBeenCalledWith(name);
      const borrowed = child['installed'].get(name)!;
      expect(borrowed.plugin).toBe(a.plugin);
      expect(borrowed.declaration).toBe(source === 'absent' ? undefined : a.declaration);
      expect(verifiedStorageImport(borrowed.plugin, borrowed.declaration)).toBe(source === 'verified');
      await parent.install([b], options);
      await child.install([b], options);
      expect(child.loadedPackages()).toEqual([{ packageName: name, reloadIdentity: 'B', contentRevision: 'B' }]);
      expect(child['installed'].get(name)?.plugin).toBe(b.plugin);
      expect(onPackageBorrowed).toHaveBeenCalledTimes(1);
      expect(onPackageFailed).not.toHaveBeenCalled();

      // Roll the ancestor back first so the child's probation rollback is compatible.
      await parent.install([source === 'absent' ? a.plugin : a], options);
      child['probation'].record({ packageName: name, kind: 'defect' });
      await child.install([], options);
      expect(child['installed'].get(name)?.plugin).toBe(a.plugin);
      expect(child['installed'].get(name)?.declaration).toBe(borrowed.declaration);
    } finally {
      await child.dispose();
      await parent.dispose();
      childHost.dispose();
      host.dispose();
    }
  });

  it('rejects a borrowed build when the ancestor changes during migration preparation', async () => {
    const name = 'swap-during-prepare';
    const build = () => scopePlugin(name, noop, { level: ['host', 'session'] });
    const host = hostFor('host');
    const childHost = hostFor();
    const parent = await served(host);
    const child = await PoServerScope.open('session', parent);
    const onPackageBorrowed = vi.fn();
    const onPackageFailed = vi.fn();
    const options = { onPackageBorrowed, onPackageFailed, onNotice: vi.fn() };
    try {
      await child.serve({ host: childHost, platform: createNodePlatform() });
      await parent.install([build()], options);
      const migrations = child['migrations'];
      const prepare = migrations.prepare.bind(migrations);
      vi.spyOn(migrations, 'prepare').mockImplementationOnce(async (...args) => {
        await parent.install([build()], options);
        return prepare(...args);
      });
      await child.install([build()], options);
      expect(onPackageFailed).toHaveBeenCalledWith(expect.objectContaining({ packageName: name, previous: 'none' }));
      expect(onPackageBorrowed).not.toHaveBeenCalled();
      expect(child.loadedPackages()).toEqual([]);
    } finally {
      await child.dispose();
      await parent.dispose();
      childHost.dispose();
      host.dispose();
    }
  });

  it('reuses the compatible ancestor build when a session requests a newer build of a package with host roots and host-only methods', async () => {
    const pluginRegistry = createPoPluginRegistry();
    const hostOnlyMethod = definePoPluginMethod({
      service: 'mixed-build-demo',
      method: 'status',
      scope: 'host',
      direction: 'client-to-server',
      input: Type.Object({}),
      output: Type.Object({ build: Type.String() }),
    });
    const hostOnlyContract = defineServiceContract<{ build: string }>('test/mixed-build-host-state', {
      scope: 'host',
    });

    const hostSetupLevels: string[] = [];
    const methodRegistrations: string[] = [];
    const sessionSawBuilds: string[] = [];

    const makeBuild = (version: string): PoEffectServerPlugin => {
      const hostRoot = defineRoot(
        Effect.gen(function* () {
          const scope = yield* PO_SERVER_SCOPE_CONTRACT;
          hostSetupLevels.push(`${version}:${scope.level}`);
          return { build: version };
        }),
        {
          services: [defineService(hostOnlyContract, Effect.succeed({ build: version }))],
        },
      );
      const statusMethod = defineMethod(
        Effect.gen(function* () {
          const root = yield* hostRoot.tag;
          methodRegistrations.push(`${version}:${root.build}`);
          return defineServerMethod(hostOnlyMethod, () => ({
            build: root.build,
          }));
        }),
      );
      const sessionRoot = defineRoot(
        Effect.gen(function* () {
          const root = yield* hostRoot.tag;
          sessionSawBuilds.push(root.build);
          return { build: root.build };
        }),
      );
      return defineEffectServerPlugin({
        name: 'mixed-build-pkg',
        provides: { host: [hostOnlyContract] },
        host: { roots: [hostRoot], contributions: { methods: [statusMethod] } },
        workspace: { roots: [], contributions: {} },
        session: { roots: [sessionRoot], contributions: {} },
      });
    };

    const notices: string[] = [];
    const failures: PoServerPackageFailure[] = [];
    const globalHost = hostFor('host', (m) => notices.push(m), pluginRegistry);
    const workspaceHost = hostFor('workspace', (m) => notices.push(m), pluginRegistry);
    const sessionHost = hostFor('session', (m) => notices.push(m), pluginRegistry);

    const global = await served(globalHost);
    const workspace = await PoServerScope.open('workspace', global);
    const session = await PoServerScope.open('session', workspace);
    try {
      const buildA = makeBuild('A');
      const buildB = makeBuild('B');

      await global.install([buildA], {
        onNotice: (m) => notices.push(m),
        onPackageFailed: (f) => failures.push(f),
      });
      await workspace.serve({
        host: workspaceHost,
        platform: createNodePlatform(),
      });
      await workspace.install([buildA], {
        onNotice: (m) => notices.push(m),
        onPackageFailed: (f) => failures.push(f),
      });

      await session.serve({
        host: sessionHost,
        platform: createNodePlatform(),
      });
      await session.install([buildB], {
        onNotice: (m) => notices.push(m),
        onPackageFailed: (f) => failures.push(f),
      });

      expect(failures).toEqual([]);
      // Host root setup ran only once, at host scope, never in workspace or session.
      expect(hostSetupLevels).toEqual(['A:host']);
      // Host-only method registered only once, from build A.
      expect(methodRegistrations).toEqual(['A:A']);
      // Session mounted using the compatible ancestor build A.
      expect(sessionSawBuilds).toEqual(['A']);
      // Host-only contract remains resolved to build A.
      expect(global.resolve(hostOnlyContract)).toEqual({ build: 'A' });
      expect(session.resolve(hostOnlyContract)).toEqual({ build: 'A' });
      // Host-only method remains callable via the plugin registry.
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'mixed-build-demo',
            method: 'status',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ build: 'A' });
    } finally {
      await session.dispose();
      await workspace.dispose();
      await global.dispose();
      sessionHost.dispose();
      workspaceHost.dispose();
      globalHost.dispose();
    }
  });

  it('borrows the workspace build on reload while the session still waits for its first generation', async () => {
    const ready = defineServiceContract<boolean>('test/session-ready', { scope: 'session' });
    const seen: string[] = [];
    const build = (version: string) =>
      defineEffectServerPlugin({
        name: 'waiting-mixed-pkg',
        workspace: { roots: [defineRoot(Effect.succeed(version))], contributions: {} },
        session: {
          roots: [
            defineRoot(
              Effect.sync(() => void seen.push(version)),
              { inject: [ready] },
            ),
          ],
          contributions: {},
        },
      });
    const workspaceHost = hostFor('workspace');
    const workspace = await served(workspaceHost);
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', workspace);
    try {
      const current = build('A');
      await workspace.install([current]);
      await session.serve({ host: sessionHost, platform: createNodePlatform() });
      await session.install([current]);
      expect(seen).toEqual([]);
      const onPackageFailed = vi.fn();
      await session.install([build('B')], { onPackageFailed });
      expect(onPackageFailed).not.toHaveBeenCalled();
      await session.bind(ready, true);
      await vi.waitFor(() => expect(seen).toEqual(['A']));
    } finally {
      await workspace.dispose();
      sessionHost.dispose();
      workspaceHost.dispose();
    }
  });

  it('handles mixed builds in reverse direction, preserves pinned running sessions, and refuses conflicting replacement at preflight', async () => {
    const events: string[] = [];
    const makeBuild = (version: string): PoEffectServerPlugin => {
      const hostRoot = defineRoot(
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`host:init:${version}`);
            return { version };
          }),
          () => Effect.sync(() => void events.push(`host:dispose:${version}`)),
        ),
      );
      const sessionRoot = defineRoot(
        Effect.acquireRelease(
          Effect.gen(function* () {
            const outer = yield* hostRoot.tag;
            events.push(`session:init:${version}->${outer.version}`);
            return { version, outer: outer.version };
          }),
          (state) => Effect.sync(() => void events.push(`session:dispose:${state.version}->${state.outer}`)),
        ),
      );
      return defineEffectServerPlugin({
        name: 'reverse-mixed-pkg',
        host: { roots: [hostRoot], contributions: {} },
        session: { roots: [sessionRoot], contributions: {} },
      });
    };

    const globalHost = hostFor('host');
    const global = await served(globalHost);
    const session1Host = hostFor('session');
    const session1 = await PoServerScope.open('session', global);
    const session2Host = hostFor('session');
    const session2 = await PoServerScope.open('session', global);
    const failures: PoServerPackageFailure[] = [];

    try {
      const buildA = makeBuild('A');
      const buildB = makeBuild('B');

      await global.install([buildA]);
      await session1.serve({
        host: session1Host,
        platform: createNodePlatform(),
      });
      await session1.install([buildA]);
      expect(events).toEqual(['host:init:A', 'session:init:A->A']);

      expect(session1.pinnedByAncestor(buildA)).toBe(false);
      expect(session1.pinnedByAncestor(buildB)).toBe(true);
      expect(session2.pinnedByAncestor(buildB)).toBe(false);
      // Trying to replace running session1 with buildB while host runs buildA is refused at preflight without teardown.
      await session1.install([buildB], {
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        packageName: 'reverse-mixed-pkg',
        previous: 'restored',
      });
      expect(events).toEqual(['host:init:A', 'session:init:A->A']);

      // Host reloads to buildB: running session1 stays pinned to buildA.
      await global.install([buildB]);
      expect(events).toEqual(['host:init:A', 'session:init:A->A', 'host:init:B']);

      expect(session1.pinnedByAncestor(buildB)).toBe(false);
      // A new session requesting older buildA selects compatible buildB from host.
      await session2.serve({
        host: session2Host,
        platform: createNodePlatform(),
      });
      await session2.install([buildA], { onNotice: () => undefined });
      expect(events).toEqual(['host:init:A', 'session:init:A->A', 'host:init:B', 'session:init:B->B']);

      // Disposing session1 releases buildA's host root lease; buildB stays live.
      await session1.dispose();
      expect(events).toEqual([
        'host:init:A',
        'session:init:A->A',
        'host:init:B',
        'session:init:B->B',
        'session:dispose:A->A',
        'host:dispose:A',
      ]);
    } finally {
      await session1.dispose();
      await session2.dispose();
      await global.dispose();
      session1Host.dispose();
      session2Host.dispose();
      globalHost.dispose();
    }
  });

  it('allows standalone session mounts when no ancestor runs the package', async () => {
    const seen: string[] = [];
    const hostRoot = defineRoot(
      Effect.sync(() => {
        seen.push('host-root');
        return { value: 'standalone' };
      }),
    );
    const sessionRoot = defineRoot(
      Effect.gen(function* () {
        const outer = yield* hostRoot.tag;
        seen.push(`session-root:${outer.value}`);
      }),
    );
    const plugin = defineEffectServerPlugin({
      name: 'standalone-pkg',
      host: { roots: [hostRoot], contributions: {} },
      session: { roots: [sessionRoot], contributions: {} },
    });

    const globalHost = hostFor('host');
    const global = await served(globalHost);
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    try {
      await session.serve({
        host: sessionHost,
        platform: createNodePlatform(),
      });
      const installed = await session.install([plugin]);
      expect(installed).toEqual(['standalone-pkg']);
      expect(seen).toEqual(['host-root', 'session-root:standalone']);
    } finally {
      await session.dispose();
      await global.dispose();
      sessionHost.dispose();
      globalHost.dispose();
    }
  });

  it('awaits async cleanup on partial registration failure, restores previous build without duplicates, and keeps healthy siblings callable', async () => {
    const pluginRegistry = createPoPluginRegistry();
    const methodOne = definePoPluginMethod({
      service: 'rollback-reg',
      method: 'one',
      scope: 'host',
      direction: 'client-to-server',
      input: Type.Object({}),
      output: Type.Object({ build: Type.String() }),
    });
    const siblingMethod = definePoPluginMethod({
      service: 'healthy-sibling',
      method: 'ping',
      scope: 'host',
      direction: 'client-to-server',
      input: Type.Object({}),
      output: Type.Object({ ok: Type.Boolean() }),
    });

    const events: string[] = [];
    const sibling = defineEffectServerPlugin({
      name: 'healthy-sibling',
      host: {
        roots: [],
        contributions: {
          methods: [defineMethod(defineServerMethod(siblingMethod, () => ({ ok: true })))],
        },
      },
    });
    const buildA = defineEffectServerPlugin({
      name: 'rollback-reg-pkg',
      host: {
        roots: [
          defineRoot(
            Effect.acquireRelease(
              Effect.sync(() => {
                events.push('A:init');
                return {};
              }),
              () => Effect.sync(() => void events.push('A:dispose')),
            ),
          ),
        ],
        contributions: {
          methods: [defineMethod(defineServerMethod(methodOne, () => ({ build: 'A' })))],
        },
      },
    });
    const buildB = defineEffectServerPlugin({
      name: 'rollback-reg-pkg',
      host: {
        roots: [],
        contributions: {
          methods: [
            defineMethod({
              register(host) {
                const reg = defineServerMethod(methodOne, () => ({
                  build: 'B',
                })).register(host);
                return {
                  mounted: reg.mounted,
                  async dispose() {
                    await new Promise((resolve) => setTimeout(resolve, 15));
                    events.push('B:async-reg-cleanup');
                    reg.dispose();
                  },
                };
              },
            }),
            defineMethod({
              register() {
                throw new Error('second method failed');
              },
            }),
          ],
        },
      },
    });

    const globalHost = hostFor('host', vi.fn(), pluginRegistry);
    const global = await served(globalHost);
    const failures: PoServerPackageFailure[] = [];
    try {
      await global.install([sibling, buildA]);
      await global.install([sibling, buildB], {
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });

      expect(failures).toEqual([
        {
          packageName: 'rollback-reg-pkg',
          reason: 'second method failed',
          previous: 'restored',
        },
      ]);
      // Two-phase: build B mounted beside the running build A, so A never stopped and nothing is remounted; B's
      // partial registration still cleaned up asynchronously before the install settled.
      expect(events).toEqual(['A:init', 'B:async-reg-cleanup']);
      // Build A is restored and callable, and healthy sibling stayed callable.
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'rollback-reg',
            method: 'one',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ build: 'A' });
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'healthy-sibling',
            method: 'ping',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ ok: true });
      // Method two from failed build B is not registered.
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'rollback-reg',
            method: 'two',
            input: {},
          },
          'client-to-server',
        ),
      ).rejects.toThrow();

      const buildC = defineEffectServerPlugin({
        name: 'rollback-reg-pkg',
        host: {
          roots: [],
          contributions: { methods: [defineMethod(defineServerMethod(methodOne, () => ({ build: 'C' })))] },
        },
      });
      const invoke = () =>
        pluginRegistry.invoke(
          { mount: { scope: 'host' }, service: 'rollback-reg', method: 'one', input: {} },
          'client-to-server',
        );
      await global.install([sibling, buildC]);
      await expect(invoke()).resolves.toEqual({ build: 'C' });
      // Two-phase: A served through B's failed attempt and retired once, after C went live.
      await vi.waitFor(() => expect(events).toEqual(['A:init', 'B:async-reg-cleanup', 'A:dispose']));
      await global.dispose();
      await expect(invoke()).rejects.toThrow();
    } finally {
      await global.dispose();
      globalHost.dispose();
    }
  });

  it('releases outer leases when a session layer fails during replacement', async () => {
    const events: string[] = [];
    const hostRoot = defineRoot(
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push('host:init');
          return { ok: true };
        }),
        () => Effect.sync(() => void events.push('host:dispose')),
      ),
    );
    const failingSessionRoot = defineRoot(
      Effect.gen(function* () {
        yield* hostRoot.tag;
        return yield* Effect.fail(new TestFailure({ message: 'session layer boom' }));
      }),
    );
    const pluginA = defineEffectServerPlugin({
      name: 'lease-cleanup-pkg',
      host: { roots: [hostRoot], contributions: {} },
      session: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              yield* hostRoot.tag;
            }),
          ),
        ],
        contributions: {},
      },
    });
    const pluginB = defineEffectServerPlugin({
      name: 'lease-cleanup-pkg',
      host: { roots: [hostRoot], contributions: {} },
      session: { roots: [failingSessionRoot], contributions: {} },
    });

    const globalHost = hostFor('host');
    const global = await served(globalHost);
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    const failures: PoServerPackageFailure[] = [];
    try {
      await global.install([pluginA]);
      await session.serve({
        host: sessionHost,
        platform: createNodePlatform(),
      });
      await session.install([pluginA]);
      // With no host build running, the session owns the replacement, so its layer failure is local to it.
      await global.uninstall(['lease-cleanup-pkg']);
      await session.install([pluginB], {
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });
      expect(failures).toEqual([
        {
          packageName: 'lease-cleanup-pkg',
          reason: 'session layer boom',
          previous: 'restored',
        },
      ]);
      // Disposing session must dispose the leased host root (proving no leaked lease).
      await session.dispose();
      expect(events.filter((e) => e === 'host:dispose').length).toBeGreaterThanOrEqual(1);
    } finally {
      await session.dispose();
      await global.dispose();
      sessionHost.dispose();
      globalHost.dispose();
    }
  });

  it('prevents an abandoned timed-out candidate from publishing late and restores the previous build', async () => {
    const pluginRegistry = createPoPluginRegistry();
    const method = definePoPluginMethod({
      service: 'timeout-guard',
      method: 'which',
      scope: 'host',
      direction: 'client-to-server',
      input: Type.Object({}),
      output: Type.Object({ build: Type.String() }),
    });
    let releaseSlow: (() => void) | undefined;
    let latePublished = false;
    const buildA = defineEffectServerPlugin({
      name: 'timeout-guard-pkg',
      host: {
        roots: [],
        contributions: {
          methods: [defineMethod(defineServerMethod(method, () => ({ build: 'A' })))],
        },
      },
    });
    const slowBuildB = defineEffectServerPlugin({
      name: 'timeout-guard-pkg',
      host: {
        roots: [
          defineRoot(
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  releaseSlow = resolve;
                }),
            ),
          ),
        ],
        contributions: {
          methods: [
            defineMethod({
              register(host) {
                latePublished = true;
                return defineServerMethod(method, () => ({
                  build: 'B',
                })).register(host);
              },
            }),
          ],
        },
      },
    });

    const globalHost = hostFor('host', vi.fn(), pluginRegistry);
    const global = await served(globalHost);
    const failures: PoServerPackageFailure[] = [];
    try {
      await global.install([buildA]);
      await global.install([slowBuildB], {
        factoryTimeoutMs: 20,
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        packageName: 'timeout-guard-pkg',
        previous: 'restored',
      });
      // Resolve the abandoned candidate late and verify it never publishes.
      releaseSlow?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(latePublished).toBe(false);
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'timeout-guard',
            method: 'which',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ build: 'A' });
    } finally {
      releaseSlow?.();
      await global.dispose();
      globalHost.dispose();
    }
  });

  it('reports restoration as lost when previous build is waiting on a missing dependency, and keeps it eligible for retry', async () => {
    const dep = defineServiceContract<{ ready: boolean }>('test/restore-dep', {
      scope: 'host',
    });
    const mounted: string[] = [];
    const buildA = defineEffectServerPlugin({
      name: 'dep-wait-pkg',
      host: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              const value = yield* dep;
              mounted.push(`A:${String(value.ready)}`);
            }),
            { inject: [dep] },
          ),
        ],
        contributions: {},
      },
    });
    const brokenB = defineEffectServerPlugin({
      name: 'dep-wait-pkg',
      host: {
        roots: [defineRoot(Effect.fail(new TestFailure({ message: 'B broke' })))],
        contributions: {},
      },
    });

    const globalHost = hostFor('host');
    const global = await served(globalHost);
    const failures: PoServerPackageFailure[] = [];
    try {
      const unbind = await global.bind(dep, { ready: true });
      await global.install([buildA]);
      expect(mounted).toEqual(['A:true']);

      // Unbind the dependency so buildA cannot mount a live generation during restore.
      await unbind();
      await global.install([brokenB], {
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });

      expect(failures).toEqual([
        {
          packageName: 'dep-wait-pkg',
          reason: 'B broke',
          previous: 'lost',
          rollbackReason: 'previous build is waiting for a missing dependency',
        },
      ]);

      // Binding the dependency again mounts buildA automatically via reconcile (still eligible for retry).
      await global.bind(dep, { ready: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mounted).toEqual(['A:true', 'A:true']);
    } finally {
      await global.dispose();
      globalHost.dispose();
    }
  });

  it('recovers cleanly after repeated failed syncs followed by a corrected build without host restart', async () => {
    const pluginRegistry = createPoPluginRegistry();
    const method = definePoPluginMethod({
      service: 'repeated-sync',
      method: 'version',
      scope: 'host',
      direction: 'client-to-server',
      input: Type.Object({}),
      output: Type.Object({ version: Type.String() }),
    });
    const siblingMethod = definePoPluginMethod({
      service: 'repeated-sibling',
      method: 'ok',
      scope: 'host',
      direction: 'client-to-server',
      input: Type.Object({}),
      output: Type.Object({ ok: Type.Boolean() }),
    });
    const cleanups: string[] = [];
    const makeGood = (version: string): PoEffectServerPlugin =>
      defineEffectServerPlugin({
        name: 'repeated-sync-pkg',
        host: {
          roots: [
            defineRoot(
              Effect.acquireRelease(Effect.succeed({ version }), () => Effect.sync(() => void cleanups.push(version))),
            ),
          ],
          contributions: {
            methods: [defineMethod(defineServerMethod(method, () => ({ version })))],
          },
        },
      });
    const makeBroken = (reason: string): PoEffectServerPlugin =>
      defineEffectServerPlugin({
        name: 'repeated-sync-pkg',
        host: {
          roots: [defineRoot(Effect.fail(new TestFailure({ message: reason })))],
          contributions: {},
        },
      });
    const sibling = defineEffectServerPlugin({
      name: 'repeated-sibling-pkg',
      host: {
        roots: [],
        contributions: {
          methods: [defineMethod(defineServerMethod(siblingMethod, () => ({ ok: true })))],
        },
      },
    });

    const globalHost = hostFor('host', vi.fn(), pluginRegistry);
    const global = await served(globalHost);
    const failures: PoServerPackageFailure[] = [];
    try {
      const buildA = makeGood('A');
      const broken1 = makeBroken('broken-1');
      const broken2 = makeBroken('broken-2');
      const buildC = makeGood('C');

      await global.install([sibling, buildA]);
      await global.install([sibling, broken1], {
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });
      await global.install([sibling, broken2], {
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });

      expect(failures).toEqual([
        {
          packageName: 'repeated-sync-pkg',
          reason: 'broken-1',
          previous: 'restored',
        },
        {
          packageName: 'repeated-sync-pkg',
          reason: 'broken-2',
          previous: 'restored',
        },
      ]);
      // Build A is still callable and sibling stayed callable.
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'repeated-sync',
            method: 'version',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ version: 'A' });
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'repeated-sibling',
            method: 'ok',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ ok: true });

      // Corrected build C installs cleanly without host restart.
      await global.install([sibling, buildC], {
        onNotice: () => undefined,
        onPackageFailed: (f) => failures.push(f),
      });
      expect(failures).toHaveLength(2);
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'repeated-sync',
            method: 'version',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ version: 'C' });
      await expect(
        pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: 'repeated-sibling',
            method: 'ok',
            input: {},
          },
          'client-to-server',
        ),
      ).resolves.toEqual({ ok: true });
      // Two-phase: the broken builds mounted beside A, which kept serving; A disposed once, when C replaced it,
      // and C has not disposed yet.
      await vi.waitFor(() => expect(cleanups).toEqual(['A']));
    } finally {
      await global.dispose();
      globalHost.dispose();
    }
  });
});

describe('shared plugin resources', () => {
  it('keeps no value that failed to create, so the next acquire creates it again', async () => {
    const scope = await PoServerScope.open('host');
    const share = scope.share<unknown>({});
    const create = vi.fn<() => string>().mockImplementationOnce(() => {
      throw new Error('not yet');
    });
    create.mockReturnValue('ready');
    try {
      await expect(share.acquire(['value', 1], create)).rejects.toThrow('not yet');
      const lease = await share.acquire(['value', 1], create);
      expect(lease.value).toBe('ready');
      expect(create).toHaveBeenCalledTimes(2);
      // A string key never collides with an array key that prints the same.
      expect((await share.acquire('value,1', () => 'other')).value).toBe('other');
    } finally {
      await scope.dispose();
    }
  });
});

describe('server plugin contracts', () => {
  it('mounts a level only once its injected contracts are bound and restarts it when one changes', async () => {
    const runtime = defineServiceContract<{ id: string }>('test/contract-runtime', { scope: 'host' });
    const global = await PoServerScope.open('host');
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    await session.serve({ host: sessionHost, platform: createNodePlatform() });
    const seen: unknown[] = [];
    const unwound = vi.fn();
    const consumer = scopePlugin(
      'consumer',
      (scope) => {
        seen.push(scope.resolve(runtime));
        return unwound;
      },
      { inject: [runtime] },
    );
    const notices: string[] = [];
    try {
      expect(
        await session.install([consumer], {
          onNotice: (message) => notices.push(message),
        }),
      ).toEqual(['consumer']);
      // Nothing provides the contract yet, so the level waits, and says what it waits for.
      expect(seen).toEqual([]);
      expect(session.snapshot().edges).toContainEqual(
        expect.objectContaining({
          name: runtime.name,
          status: 'waiting',
          service: null,
        }),
      );
      expect(notices).toEqual([expect.stringContaining("waits for contract 'test/contract-runtime'")]);
      const withdraw = await global.bind(runtime, { id: 'v1' });
      await vi.waitFor(() => expect(seen).toEqual([{ id: 'v1' }]));
      expect(session.snapshot().edges.filter((edge) => edge.name === runtime.name)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: 'resolved',
            service: `${global.label}:service:${runtime.name}`,
          }),
        ]),
      );
      await withdraw();
      await global.bind(runtime, { id: 'v2' });
      await vi.waitFor(() => expect(seen).toEqual([{ id: 'v1' }, { id: 'v2' }]));
      expect(unwound).toHaveBeenCalledOnce();
    } finally {
      await global.dispose();
      sessionHost.dispose();
    }
  });

  it('mounts a required consumer without waiting when a later package has already bound its contract', async () => {
    const contract = defineServiceContract<string>('test/late-session-binding', { scope: 'session' });
    const host = hostFor();
    const session = await served(host);
    const seen = vi.fn();
    try {
      const installing = session.install(
        [
          loaded('consumer', (scope) => void seen(scope.resolve(contract)), true, { inject: [contract] }),
          loaded('provider', async (scope) => {
            await scope.provide(contract, 'ready');
          }),
        ],
        { factoryTimeoutMs: 2_000 },
      );
      await vi.waitFor(() => expect(seen).toHaveBeenCalledWith('ready'), {
        timeout: 500,
      });
      await expect(installing).resolves.toEqual(['consumer', 'provider']);
    } finally {
      await session.dispose();
      host.dispose();
    }
  });

  it('holds a required package for the factory bound: it mounts if its provider arrives, else the install rejects', async () => {
    const runtime = defineServiceContract<{ id: string }>('test/required-runtime', { scope: 'host' });
    const global = await PoServerScope.open('host');
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    await session.serve({ host: sessionHost, platform: createNodePlatform() });
    const seen: unknown[] = [];
    const consumer = (name: string) =>
      loaded(name, (scope) => void seen.push(scope.resolve(runtime)), true, {
        inject: [runtime],
      });
    const failed: PoServerPackageFailure[] = [];
    const options = {
      onNotice: noop,
      onPackageFailed: (failure: PoServerPackageFailure) => failed.push(failure),
    };
    try {
      await expect(
        session.install([consumer('never')], {
          ...options,
          factoryTimeoutMs: 20,
        }),
      ).rejects.toThrow("server package 'never' is required but still waits for 'test/required-runtime' after 20 ms");
      expect(failed).toEqual([
        {
          packageName: 'never',
          reason: 'not ready after 20 ms',
          previous: 'none',
        },
      ]);
      await session.uninstall(['never']);
      const installing = session.install([consumer('late')], {
        ...options,
        factoryTimeoutMs: 5_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(seen).toEqual([]);
      await global.bind(runtime, { id: 'v1' });
      await expect(installing).resolves.toEqual(['late']);
      expect(seen).toEqual([{ id: 'v1' }]);
      // Closing the scope releases a held install at once instead of after its bound.
      const absent = defineServiceContract<{ id: string }>('test/required-absent', { scope: 'host' });
      const held = session.install([loaded('held', noop, true, { inject: [absent] })], {
        ...options,
        factoryTimeoutMs: 5_000,
      });
      const startedAt = Date.now();
      await session.dispose();
      await expect(held).rejects.toThrow();
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      await global.dispose();
      sessionHost.dispose();
    }
  });
  it('builds a routed hook in the level context, which carries only the contracts its roots inject', async () => {
    const runtime = defineServiceContract<{ id: string }>('test/hook-runtime', {
      scope: 'host',
    });
    const other = defineServiceContract<{ id: string }>('test/hook-other', {
      scope: 'host',
    });
    const global = await PoServerScope.open('host');
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    await session.serve({ host: sessionHost, platform: createNodePlatform() });
    const registered: PoHeadlessHook[] = [];
    await session.bind(PoHeadlessHost, {
      registerHook(hook: PoHeadlessHook) {
        registered.push(hook);
        return { dispose: () => undefined };
      },
      forOwner() {
        return this;
      },
    } as unknown as PoHeadlessHostService);
    const hook = defineHook(
      Effect.gen(function* () {
        const value = yield* runtime;
        return {
          event: 'operation_before' as const,
          name: 'declared',
          description: 'Reads an injected contract.',
          handle: () => ({ notes: [value.id] }),
        };
      }),
    );
    const sneaky = defineHook(
      Effect.gen(function* () {
        const value = yield* other;
        return {
          event: 'operation_before' as const,
          name: 'sneaky',
          description: 'Reads a contract it did not inject.',
          handle: () => ({ notes: [value.id] }),
        };
      }),
    );
    const plugin = (name: string, surface: typeof hook) =>
      defineEffectServerPlugin({
        name,
        session: {
          roots: [defineRoot(Effect.void, { inject: [runtime] })],
          contributions: { hooks: [surface] },
        },
      });
    try {
      await global.bind(runtime, { id: 'v1' });
      // Bound and visible, but not injected by the consumer, so its hook cannot build.
      await global.bind(other, { id: 'hidden' });
      expect(await session.install([plugin('consumer', hook)])).toEqual(['consumer']);
      await vi.waitFor(() => expect(registered).toHaveLength(1));
      expect(registered[0]!.handle({} as never, {} as never)).toEqual({
        notes: ['v1'],
      });
      const notices: string[] = [];
      expect(
        await session.install([plugin('sneaky', sneaky)], {
          onNotice: (m) => notices.push(m),
        }),
      ).toEqual(['consumer']);
      expect(notices).toEqual([expect.stringContaining("server package 'sneaky' did not install")]);
      expect(registered).toHaveLength(1);
    } finally {
      await global.dispose();
      sessionHost.dispose();
    }
  });

  it('registers same-level hooks in declaration order, since dispatch stops at the first block', async () => {
    const global = await PoServerScope.open('host');
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    await session.serve({ host: sessionHost, platform: createNodePlatform() });
    const registered: (string | undefined)[] = [];
    await session.bind(PoHeadlessHost, {
      registerHook(hook: PoHeadlessHook) {
        registered.push(hook.name);
        return { dispose: () => undefined };
      },
      forOwner() {
        return this;
      },
    } as unknown as PoHeadlessHostService);
    const hook = (name: string) =>
      defineHook(
        Effect.succeed({
          event: 'operation_before' as const,
          name,
          description: `Guard ${name}.`,
          handle: () => undefined,
        }),
      );
    try {
      const plugin = defineEffectServerPlugin({
        name: 'ordered',
        session: {
          roots: [defineRoot(Effect.void)],
          contributions: { hooks: [hook('a'), hook('b'), hook('c')] },
        },
      });
      expect(await session.install([plugin])).toEqual(['ordered']);
      await vi.waitFor(() => expect(registered).toHaveLength(3));
      expect(registered).toEqual(['a', 'b', 'c']);
    } finally {
      await global.dispose();
      sessionHost.dispose();
    }
  });

  it('withdraws the siblings of a refused registration before the host flushes, so none is ever visible', async () => {
    const global = await PoServerScope.open('host');
    const sessionHost = hostFor('session');
    const session = await PoServerScope.open('session', global);
    await session.serve({ host: sessionHost, platform: createNodePlatform() });
    const live = new Set<string | undefined>();
    const flushed: (string | undefined)[][] = [];
    await session.bind(PoHeadlessHost, {
      registerHook(hook: PoHeadlessHook) {
        if (hook.name === 'refused') return { mounted: false, dispose: () => undefined };
        live.add(hook.name);
        // Like the kernel: registrations coalesce into one microtask flush.
        queueMicrotask(() => flushed.push([...live]));
        return { dispose: () => live.delete(hook.name) };
      },
      forOwner() {
        return this;
      },
    } as unknown as PoHeadlessHostService);
    const hook = (name: string) =>
      defineHook(
        Effect.succeed({
          event: 'operation_before' as const,
          name,
          description: `Guard ${name}.`,
          handle: () => undefined,
        }),
      );
    try {
      const plugin = defineEffectServerPlugin({
        name: 'partial',
        session: {
          roots: [defineRoot(Effect.void)],
          contributions: { hooks: [hook('a'), hook('b'), hook('refused')] },
        },
      });
      const notices: string[] = [];
      expect(await session.install([plugin], { onNotice: (m) => notices.push(m) })).toEqual([]);
      expect(notices).toEqual([expect.stringContaining("server package 'partial' did not install")]);
      expect(flushed.flat()).toEqual([]);
      expect(live.size).toBe(0);
    } finally {
      await global.dispose();
      sessionHost.dispose();
    }
  });
  it('folds the contracts the roots of each level inject, cumulatively and once each', () => {
    const runtime = defineServiceContract<unknown>('test/runtime', {
      scope: 'host',
    });
    const inventory = defineServiceContract<unknown>('test/inventory', {
      scope: 'workspace',
    });
    const rootGlobal = defineRoot(Effect.succeed(1), { inject: [runtime] });
    const rootSession = defineRoot(Effect.succeed(2), {
      inject: [runtime, inventory],
    });
    expect(
      defineEffectServerPlugin({
        name: 'folded',
        host: { roots: [rootGlobal], contributions: {} },
        workspace: { roots: [], contributions: {} },
        session: { roots: [rootSession], contributions: {} },
      }).injects,
    ).toEqual({
      host: [runtime],
      workspace: [runtime],
      session: [runtime, inventory],
    });
    expect(
      defineEffectServerPlugin({
        name: 'none',
        host: { roots: [defineRoot(Effect.succeed(0))], contributions: {} },
      }).injects,
    ).toEqual({});
  });

  it('binds a provided contract from the root service that implements it', async () => {
    const provided = defineServiceContract<string>('test/provided', {
      scope: 'host',
    });
    const global = await PoServerScope.open('host');
    try {
      await global.install([
        defineEffectServerPlugin({
          name: 'provider',
          provides: { host: [provided] },
          host: {
            roots: [
              defineRoot(Effect.void, {
                services: [defineService(provided, Effect.succeed('value'))],
              }),
            ],
            contributions: {},
          },
        }),
      ]);
      expect(global.resolve(provided)).toBe('value');
      await global.uninstall(['provider']);
      expect(global.resolve(provided)).toBeUndefined();
    } finally {
      await global.dispose();
    }
  });

  describe('install order', () => {
    const provided = defineServiceContract<string>('test/ordered', {
      scope: 'host',
    });
    const other = defineServiceContract<string>('test/other', {
      scope: 'host',
    });
    const provider = (name: string, contract = provided, inject: (typeof provided)[] = []) =>
      defineEffectServerPlugin({
        name,
        provides: { host: [contract] },
        host: {
          roots: [
            defineRoot(Effect.void, {
              inject,
              services: [defineService(contract, Effect.succeed(name))],
            }),
          ],
          contributions: {},
        },
      });
    const reader = defineEffectServerPlugin({
      name: 'reader',
      host: {
        roots: [defineRoot(Effect.void, { inject: [provided] })],
        contributions: {},
      },
    });

    it('mounts a provider before the package that injects it, whatever order they arrive in', async () => {
      const global = await PoServerScope.open('host');
      try {
        expect(await global.install([reader, provider('provider')])).toEqual(['provider', 'reader']);
        expect(global.resolve(provided)).toBe('provider');
      } finally {
        await global.dispose();
      }
    });

    it('refuses both providers of a contract provided twice in one scope, instead of the first to mount', async () => {
      const global = await PoServerScope.open('host');
      const notices: string[] = [];
      const failed: string[] = [];
      try {
        const installed = await global.install([provider('second'), provider('first'), reader], {
          onNotice: (message) => notices.push(message),
          onPackageFailed: ({ packageName }) => failed.push(packageName),
        });
        expect(installed).toEqual(['reader']);
        expect(failed).toEqual(['second', 'first']);
        expect(notices).toContain(
          "server package 'first' did not install (contract 'test/ordered' is provided by first and second in the host scope)",
        );
        expect(global.resolve(provided)).toBeUndefined();
      } finally {
        await global.dispose();
      }
    });

    it('reports packages that inject each other with the cycle path', async () => {
      const global = await PoServerScope.open('host');
      const notices: string[] = [];
      try {
        await global.install([provider('b', other, [provided]), provider('a', provided, [other])], {
          onNotice: (message) => notices.push(message),
        });
        expect(notices).toEqual(['server packages a -> b inject each other in a cycle.']);
      } finally {
        await global.dispose();
      }
    });
  });
});

describe('PoServerScope platform services', () => {
  it.each(['host', 'workspace', 'session'] as const)(
    'publishes po/fs, po/shell, po/sqlite and po/session-storage to %s packages',
    async (level) => {
      const cleanup = vi.fn(async () => undefined);
      const env = { cleanup } as unknown as ReturnType<PoPlatform['env']>;
      const sqlite: PoPlatform['sqlite'] = { abiVersion: 1, open: vi.fn() };
      const envFor = vi.fn(() => env);
      const sessions: PoPlatform['sessions'] = {
        abiVersion: 1,
        open: vi.fn(),
        openReadOnly: vi.fn(),
        list: vi.fn(async () => []),
      };
      const platform: PoPlatform = {
        abiVersion: 1,
        homeDirectory: '/home',
        env: envFor,
        sqlite,
        sessions,
      };
      const seen: unknown[] = [];
      const host = createPoServerHost({
        scope: level,
        context: {
          scope: level,
          workspaceId: 'ws',
          cwd: '/repo',
          onNotice: vi.fn(),
        },
      });
      const scope = await PoServerScope.open(level);
      await scope.serve({ host, platform });
      const installed = await scope.install([
        scopePlugin(
          'platform-reader',
          (view) => {
            seen.push(
              view.resolve(PO_FS_CONTRACT),
              view.resolve(PO_SHELL_CONTRACT),
              view.resolve(PO_SQLITE_CONTRACT),
              view.resolve(PO_SESSION_STORAGE_CONTRACT),
            );
          },
          {
            level,
            inject: [PO_FS_CONTRACT, PO_SHELL_CONTRACT, PO_SQLITE_CONTRACT, PO_SESSION_STORAGE_CONTRACT],
          },
        ),
      ]);
      expect(installed).toEqual(['platform-reader']);
      expect(seen).toEqual([env, env, sqlite, sessions]);
      expect(envFor).toHaveBeenCalledWith('/repo');
      await scope.dispose();
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it('publishes po/isolate only when the platform binds one', async () => {
    const env = {
      cleanup: vi.fn(async () => undefined),
    } as unknown as ReturnType<PoPlatform['env']>;
    const base: PoPlatform = {
      abiVersion: 1,
      homeDirectory: '/home',
      env: () => env,
      sqlite: { abiVersion: 1, open: vi.fn() },
      sessions: {
        abiVersion: 1,
        open: vi.fn(),
        openReadOnly: vi.fn(),
        list: vi.fn(async () => []),
      },
    };
    const isolate: PoPlatform['isolate'] = {
      abiVersion: 1,
      liveObjects: true,
      run: vi.fn(),
    };
    const readIsolate = async (platform: PoPlatform): Promise<unknown> => {
      const host = createPoServerHost({
        scope: 'session',
        context: {
          scope: 'session',
          workspaceId: 'ws',
          cwd: '/repo',
          onNotice: vi.fn(),
        },
      });
      const scope = await PoServerScope.open('session');
      await scope.serve({ host, platform });
      let seen: unknown;
      await scope.install([scopePlugin('isolate-reader', (view) => void (seen = view.resolve(PO_ISOLATE_CONTRACT)))]);
      await scope.dispose();
      return seen;
    };
    await expect(readIsolate({ ...base, isolate })).resolves.toBe(isolate);
    await expect(readIsolate(base)).resolves.toBeUndefined();
  });
});
