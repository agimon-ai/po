import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderHostEntry, type PoHostPluginOptions } from '@agimon-ai/po-build/rolldown';
import { HostRuntime, Protocol } from '@agimon-ai/po-contract';
import { makePlatform } from '@agimon-ai/po-core/platform';
import { createPoServerHost, PO_SQLITE_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Option, type ManagedRuntime } from 'effect';
import { afterAll, describe, expect, it } from 'vitest';

// Generated modules live inside this package so their bare imports resolve to its own dependencies.
const scratch = fs.mkdtempSync(path.join(import.meta.dirname, '.host-entry-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const platformModule = path.join(
  import.meta.dirname,
  '../../../../hosts/po-host-node/src/services/nodePlatform/index.ts',
);

const HOME_OVERRIDE = `import { Effect, Layer } from 'effect';
import { HostRuntime } from '@agimon-ai/po-contract';
export const Live = Layer.effect(HostRuntime)(
  Effect.gen(function* () {
    const base = yield* HostRuntime;
    return { ...base, homeDirectory: base.homeDirectory + '/override' };
  }),
);
`;
const PROTOCOL_OVERRIDE = `import { Layer } from 'effect';
import { Protocol } from '@agimon-ai/po-contract';
export const custom = { createServer: () => undefined, createClient: () => undefined };
export const Live = Layer.succeed(Protocol)(custom);
`;
const SQLITE_SENTINEL = `import { Layer } from 'effect';
import { Sqlite } from '@agimon-ai/po-contract';
export const sentinel = { abiVersion: 1, open: async () => { throw new Error('sentinel'); } };
export const Live = Layer.succeed(Sqlite)(sentinel);
`;

let counter = 0;
async function entry(options: Omit<PoHostPluginOptions, 'target' | 'platformModule'>) {
  const name = `entry${counter++}`;
  const overrides: Record<string, string> = {};
  for (const [service, source] of Object.entries(options.overrides ?? {})) {
    const file = path.join(scratch, `${name}-${service}.ts`);
    fs.writeFileSync(file, source);
    overrides[service] = file;
  }
  const file = path.join(scratch, `${name}.mjs`);
  fs.writeFileSync(file, renderHostEntry({ ...options, overrides, target: 'node', platformModule }));
  return (await import(pathToFileURL(file).href)) as {
    makeHostRuntime(options?: { homeDirectory?: string }): ManagedRuntime.ManagedRuntime<never, never>;
  };
}

async function read(runtime: ManagedRuntime.ManagedRuntime<never, never>) {
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const host = yield* Effect.serviceOption(HostRuntime);
        const protocol = yield* Effect.serviceOption(Protocol);
        return { host: Option.getOrUndefined(host), protocol };
      }) as Effect.Effect<{ host: { homeDirectory: string } | undefined; protocol: Option.Option<unknown> }>,
    );
  } finally {
    await runtime.dispose();
  }
}

describe('generated Node host entry', () => {
  it('has no Protocol service at all when transport is false', async () => {
    const { makeHostRuntime } = await entry({ transport: false });
    const { host, protocol } = await read(makeHostRuntime({ homeDirectory: '/home/po' }));
    expect(host?.homeDirectory).toBe('/home/po');
    expect(Option.isNone(protocol)).toBe(true);
  });

  it('lets an override read and replace the base service it names', async () => {
    const { makeHostRuntime } = await entry({ transport: false, overrides: { HostRuntime: HOME_OVERRIDE } });
    expect((await read(makeHostRuntime({ homeDirectory: '/home/po' }))).host?.homeDirectory).toBe('/home/po/override');
  });

  it('adds the transport once and lets a Protocol override win over it', async () => {
    const withTransport = await read((await entry({})).makeHostRuntime({ homeDirectory: '/home/po' }));
    expect(Option.isSome(withTransport.protocol)).toBe(true);
    const overridden = await entry({ overrides: { Protocol: PROTOCOL_OVERRIDE } });
    const { custom } = (await import(pathToFileURL(path.join(scratch, `entry${counter - 1}-Protocol.ts`)).href)) as {
      custom: unknown;
    };
    const { protocol } = await read(overridden.makeHostRuntime({ homeDirectory: '/home/po' }));
    expect(Option.getOrUndefined(protocol)).toBe(custom);
  });

  it('serves a service the host Layer supplies inside the server scope', async () => {
    const { makeHostRuntime } = await entry({ overrides: { Sqlite: SQLITE_SENTINEL } });
    const { sentinel } = (await import(pathToFileURL(path.join(scratch, `entry${counter - 1}-Sqlite.ts`)).href)) as {
      sentinel: unknown;
    };
    const runtime = makeHostRuntime({ homeDirectory: '/home/po' });
    const scope = await PoServerScope.open('host');
    const context = {
      scope: 'host' as const,
      cwd: '/home/po',
      onNotice() {},
      clientPlugins: { available: true, packages: [] },
    };
    const host = createPoServerHost({ scope: 'host', context });
    try {
      const platform = await runtime.runPromise(makePlatform as Effect.Effect<Effect.Success<typeof makePlatform>>);
      await scope.serve({ host, platform });
      expect(scope.service().resolve(PO_SQLITE_CONTRACT)).toBe(sentinel);
    } finally {
      await scope.dispose();
      host.dispose();
      await runtime.dispose();
    }
  });
});
