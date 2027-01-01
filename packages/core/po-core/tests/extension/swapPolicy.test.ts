import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineChannel, defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import type { ServerMigrationSource } from '../../src/schemas/hostServiceContracts';
import type { PoApiContext } from '../../src/schemas/packageApi';
import { defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from '../../src/schemas/serverScope';
import { MigrationProvider } from '../../src/server/migrationProvider';
import { PoServerScope } from '../../src/server/serverScope';
import { addsMigrations } from '../../src/server/serverScopeSupport';
import { resolvePackageSwapPolicy, stopsFirst } from '../../src/server/serverScopeSwap';
import { createPoServerHost } from '../../src/services/serverHost';

// Step 3: two-phase swaps by default, stop-first for exclusive roots, forward migrations, trust downgrades and
// the operator's 'replace' switch.

const DB = defineServiceContract<{ readonly version: string }>('test/swap-policy/db', { scope: 'session' });

function versioned(version: string, events: string[], exclusive: boolean) {
  return defineEffectServerPlugin({
    name: 'db',
    session: {
      roots: [
        defineRoot(
          Effect.acquireRelease(
            Effect.gen(function* () {
              const scope = yield* PO_SERVER_SCOPE_CONTRACT;
              events.push(`start ${version}`);
              yield* Effect.promise(() => scope.provide(DB, { version }));
            }),
            () => Effect.sync(() => void events.push(`stop ${version}`)),
          ),
          { exclusive },
        ),
      ],
      contributions: {},
    },
  });
}

async function served() {
  const context: PoApiContext = { scope: 'session', sessionId: 'swap', cwd: '/repo', onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'session', context });
  const scope = await PoServerScope.open('session');
  await scope.serve({ host, platform: createNodePlatform() });
  return {
    scope,
    close: async () => {
      await scope.dispose();
      host.dispose();
    },
  };
}

describe('swap policy through PoServerScope', () => {
  it('mounts a non-exclusive candidate before retiring the running generation', async () => {
    const { scope, close } = await served();
    const events: string[] = [];
    try {
      await scope.install([versioned('v1', events, false)]);
      await scope.install([versioned('v2', events, false)]);
      // v1 retires on a background path after v2 is live.
      await vi.waitFor(() => expect(events).toEqual(['start v1', 'start v2', 'stop v1']));
      expect(scope.resolve(DB)).toEqual({ version: 'v2' });
    } finally {
      await close();
    }
  });

  it('stops an exclusive root before its candidate starts, so two never run side by side', async () => {
    const { scope, close } = await served();
    const events: string[] = [];
    try {
      await scope.install([versioned('v1', events, true)]);
      await scope.install([versioned('v2', events, true)]);
      expect(events).toEqual(['start v1', 'stop v1', 'start v2']);
      expect(scope.resolve(DB)).toEqual({ version: 'v2' });
    } finally {
      await close();
    }
  });

  it("stops first for every package under the 'replace' switch", async () => {
    const { scope, close } = await served();
    const events: string[] = [];
    try {
      await scope.install([versioned('v1', events, false)]);
      await scope.install([versioned('v2', events, false)], { swap: 'replace' });
      expect(events).toEqual(['start v1', 'stop v1', 'start v2']);
    } finally {
      await close();
    }
  });
});

describe('stopsFirst', () => {
  const plugin = versioned('x', [], false);
  const exclusive = versioned('x', [], true);
  const base = {
    level: 'session' as const,
    plugin,
    previous: plugin,
    swap: undefined,
    forwardMigration: false,
    trustDowngrade: false,
  };
  const legacyRoot = defineRoot(Effect.void);
  const overlapRoot = defineRoot(Effect.void, { exclusive: false });
  const legacy = defineEffectServerPlugin({ name: 'db', session: { roots: [legacyRoot], contributions: {} } });
  const channel = defineEffectServerPlugin({
    name: 'db',
    session: { roots: [], contributions: { channels: [defineChannel(Effect.die('not mounted'))] } },
  });

  it('keeps legacy stateless swaps two-phase but requires unanimous consent for stateful overlap', () => {
    expect(resolvePackageSwapPolicy({ ...base, previous: legacy, plugin: legacy })).toEqual({
      stopFirst: false,
      reason: 'default_two_phase_stateless',
    });
    expect(resolvePackageSwapPolicy({ ...base, hasMigrations: true, previousRegisteredChannel: true })).toEqual({
      stopFirst: false,
      reason: 'explicit_overlap',
    });
    const mixed = defineEffectServerPlugin({
      name: 'db',
      session: { roots: [overlapRoot, legacyRoot], contributions: {} },
    });
    for (const change of [
      { previous: legacy, hasMigrations: true },
      { plugin: mixed, hasMigrations: true },
      { plugin: legacy, previousRegisteredChannel: true },
      { previous: channel },
      { plugin: channel },
    ]) {
      expect(resolvePackageSwapPolicy({ ...base, ...change })).toEqual({
        stopFirst: true,
        reason: 'legacy_stateful_default_stop_first',
      });
    }
    expect(stopsFirst({ ...base, level: 'host', previous: channel })).toBe(false);
  });

  it('protects legacy host roots with unchanged declared migrations', () => {
    const host = defineEffectServerPlugin({ name: 'db', host: { roots: [legacyRoot], contributions: {} } });
    expect(stopsFirst({ ...base, level: 'host', previous: host, plugin: host, hasMigrations: true })).toBe(true);
  });

  it('gives first install precedence over mandatory overrides', () => {
    expect(resolvePackageSwapPolicy({ ...base, previous: undefined, swap: 'replace', forwardMigration: true })).toEqual(
      {
        stopFirst: false,
        reason: 'first_install',
      },
    );
  });

  it('is two-phase by default and for a first install', () => {
    expect(stopsFirst(base)).toBe(false);
    expect(stopsFirst({ ...base, previous: undefined, plugin: exclusive })).toBe(false);
  });
  it('stops first for exclusive roots on either side, forward migrations, trust downgrades and replace', () => {
    expect(stopsFirst({ ...base, plugin: exclusive })).toBe(true);
    expect(stopsFirst({ ...base, previous: exclusive })).toBe(true);
    expect(stopsFirst({ ...base, forwardMigration: true })).toBe(true);
    expect(stopsFirst({ ...base, trustDowngrade: true })).toBe(true);
    expect(stopsFirst({ ...base, swap: 'replace' })).toBe(true);
  });
});

it('reuses unchanged migration sources but merges new requirements from siblings', async () => {
  const provider = new MigrationProvider();
  const first: ServerMigrationSource = { ownerPackage: 'p', contributions: [], required: false };
  provider.levels.set({}, new Map([['p', first]]));
  const sibling = new Map([['p', { ...first }]]);
  provider.levels.set({}, sibling);
  const grant = provider.grantFor(1, () => true);
  let selected: ServerMigrationSource | undefined;
  grant.follow(async (sources) => {
    selected = sources[0];
  });
  await grant.refresh();
  expect(selected).toBe(first);
  sibling.set('p', { ...first, required: true, models: {} });
  await grant.refresh();
  expect(selected).toMatchObject({ required: true, models: {} });
  expect(first.required).toBe(false);
});

describe('addsMigrations', () => {
  const source = (ids: readonly string[]): ServerMigrationSource =>
    ({ ownerPackage: 'p', required: false, contributions: ids.map((id) => ({ id })) }) as never;
  it('detects a contribution the previous source lacked', () => {
    expect(addsMigrations(undefined, source(['1']))).toBe(true);
    expect(addsMigrations(source(['1']), source(['1']))).toBe(false);
    expect(addsMigrations(source(['1']), source(['1', '2']))).toBe(true);
    expect(addsMigrations(source(['1', '2']), source(['1']))).toBe(false);
  });
});
