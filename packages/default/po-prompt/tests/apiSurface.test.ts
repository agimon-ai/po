import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import { AGENT_DIR_ENV } from '../src/constants/promptStore';
import { apiContracts } from '../src/schemas/apiContracts';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const dirs: string[] = [];
const scopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Installs the real generated server plugin at one scope and collects what it mounted. */
async function mountedApis(
  scope: PoServerHostService['scope'],
  span = vi.fn(Tracer.nativeTracer.span),
): Promise<MountedApi[]> {
  const telemetry = {
    tracer: Tracer.make({ span }),
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => undefined,
  };
  // The routes open a real store in the directory the host admits. A temporary one keeps the probe away from
  // the developer's own prompt library, which a bare host would otherwise resolve out of the home directory.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-prompt-surface-'));
  dirs.push(agentDir);
  const registered: MountedApi[] = [];
  const host = {
    scope,
    context: {
      locality: 'local',
      environment: { [AGENT_DIR_ENV]: agentDir },
      homeDirectory: agentDir,
    } as unknown as PoServerHostService['context'],
    registerApi(candidate: MountedApi) {
      registered.push(candidate);
      return { mounted: true, dispose() {} };
    },
    registerMethod: () => ({ mounted: true, dispose() {} }),
    registerChannel: () => ({ mounted: true, dispose() {} }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const serverScope = await PoServerScope.open(scope);
  scopes.push(serverScope);
  await serverScope.serve({ host, platform: { ...createNodePlatform(), telemetry } });
  expect(await serverScope.install([serverPlugin])).toEqual([serverPlugin.name]);
  return registered;
}

/**
 * Checks that what the contract promises is what the server plugin serves.
 *
 * Nothing else compares the two halves. This package's API lived behind a flat
 * `api/route.server.ts` whose base path came from a hand-written constant, so
 * the contract, the mount and the URLs the page built were three independent
 * copies of the word `prompts`.
 *
 * Only the global scope is asserted. The generated server entry cascades a
 * global contribution into workspace and session, so the same API answers
 * there too, by design and by the page's own use of it; the contract describes
 * the mount rather than the cascade, and asserting the cascaded scopes here
 * would be testing the host's composition rather than this package's promise.
 */
describe('the declared API surface', () => {
  it('serves the mounted library without tracing request text or names', async () => {
    const span = vi.fn(Tracer.nativeTracer.span);
    const [api] = await mountedApis('host', span);
    const handler = api!.start({ scope: 'host', onNotice() {} } as Parameters<MountedApi['start']>[0]);
    const saved = await handler.fetch(
      new Request('http://po/prompts/private-name', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Private prompt' }),
      }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ replaced: false, prompt: { text: 'Private prompt' } });
    const listed = await handler.fetch(new Request('http://po/prompts'));
    expect(await listed.json()).toMatchObject({ prompts: [{ name: 'private-name', text: 'Private prompt' }] });
    expect(
      span.mock.results
        .filter((result) => result.type === 'return' && result.value.name === 'po_prompt.request')
        .map((result) => [...result.value.attributes]),
    ).toEqual(Array.from({ length: 2 }, () => []));
    handler.close();
  });
  it('answers an already cancelled request with 499 and never repeats its reason', async () => {
    const [api] = await mountedApis('host');
    const handler = api!.start({ scope: 'host', onNotice() {} } as Parameters<MountedApi['start']>[0]);
    const request = (reason: unknown) => new Request('http://po/prompts', { signal: AbortSignal.abort(reason) });
    // The generation gate answers before the route runs, whatever the reason is.
    for (const reason of [new Error('Caller stopped'), { private: 'caller payload' }]) {
      const response = await handler.fetch(request(reason));
      expect(response.status).toBe(499);
      expect(await response.text()).toBe('');
    }
    handler.close();
  });

  it('mounts every route the contract declares at global scope', async () => {
    await expect(
      assertContractSurface({
        contract: apiContracts,
        scope: 'host',
        apis: await mountedApis('host'),
        // Both name-bearing routes refuse an unusable name with a 400, which is
        // this package's own answer and not the framework's miss, so the
        // literal `{name}` segment is a usable probe for liveness.
        probe: {
          'prompts.save': { body: '{}', headers: { 'content-type': 'application/json' } },
        },
      }),
    ).resolves.toBeUndefined();
  });
});
