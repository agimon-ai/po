import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import { PI_CODING_AGENT_DIR_ENV } from '../src/constants/runnerPaths';
import { apiContracts } from '../src/schemas/apiContracts';
import { routes } from '../src/types/apiRoutes';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const SESSION_ID = 'surface-session';

const dirs: string[] = [];
const scopes: PoServerScope[] = [];
let previousAgentDir: string | undefined;

beforeEach(() => {
  // The routes resolve a run out of a real store, and a bare one reads the
  // developer's own runner directory. Pi's own override points it at an empty
  // temporary one, so every probe below is answered by "no such runner".
  previousAgentDir = process.env[PI_CODING_AGENT_DIR_ENV];
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-surface-'));
  dirs.push(agentDir);
  process.env[PI_CODING_AGENT_DIR_ENV] = agentDir;
});

afterEach(async () => {
  // First, so the runner host closes before its store directory goes.
  for (const scope of scopes.splice(0)) await scope.dispose();
  if (previousAgentDir === undefined) delete process.env[PI_CODING_AGENT_DIR_ENV];
  else process.env[PI_CODING_AGENT_DIR_ENV] = previousAgentDir;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Applies the real generated server plugin at session scope and collects what it mounted. */
async function mountedApis(): Promise<MountedApi[]> {
  const registered: MountedApi[] = [];
  // The session root refuses to build without one; nothing here publishes.
  const directEvents: PoDirectEventBus = {
    publish: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
    close: vi.fn(),
  };
  const host = {
    scope: 'session',
    sessionId: SESSION_ID,
    context: {
      locality: 'local',
      cwd: '/repo',
      environment: {
        PI_CODING_AGENT_DIR: process.env[PI_CODING_AGENT_DIR_ENV],
        PO_SESSION_TEMP_DIR: process.env[PI_CODING_AGENT_DIR_ENV],
      },
      directEvents,
    } as unknown as PoServerHostService['context'],
    registerApi(candidate: MountedApi) {
      registered.push(candidate);
      return { dispose() {} };
    },
    registerMethod: () => ({ dispose() {} }),
    registerChannel: () => ({ dispose() {} }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  // A scope of one, as a host without a hub opens it: the plugin reads its shared store from here.
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  await scope.serve({ host, platform: createNodePlatform() });
  const failures: string[] = [];
  await scope.install([serverPlugin], { onPackageFailed: (failure) => failures.push(failure.reason) });
  expect(failures).toEqual([]);
  return registered;
}

/**
 * Checks that what the contract promises is what the server plugin serves.
 *
 * Nothing else compares the two halves. Session scope only: this package mounts
 * `api/runner/` under `workspaces/sessions/`, and the contract declares all
 * routes there, so that is the whole of its promise.
 *
 * The two stream routes are probed like any other. Both resolve the run before
 * `streamSSE` is reached, and no run exists in the temporary store, so each
 * answers its own 404 and the assertion never waits on an open socket. A probe
 * that did reach the stream would hang here rather than fail, which is worth
 * knowing before adding a fixture run.
 */
describe('the declared API surface', () => {
  it('declares every implemented client route, including finite native reads', () => {
    for (const route of Object.values(routes)) {
      const path = route.path.replace(/:([A-Za-z0-9_]+)/gu, '{$1}');
      const contract = apiContracts.http.find((entry) => entry.method === route.method && entry.path === path);
      expect(contract, `${route.method} ${path}`).toBeDefined();
      expect(contract).toMatchObject({ scope: 'session', basePath: 'runner', authentication: 'owner' });
      if ('query' in route)
        expect(contract?.parameters?.filter((parameter) => parameter.in === 'query').map(({ name }) => name)).toEqual(
          route.query,
        );
    }
  });

  it.each(['log', 'screen'])('describes finite %s output and bounded byte offsets', (kind) => {
    const contract = apiContracts.http.find((entry) => entry.path === `/runners/{runId}/${kind}/read`)!;
    expect(contract).toBeDefined();
    const schema = contract.responses['200'].schema;
    expect(
      Value.Check(schema as TSchema, {
        chunk: 'aGVsbG8=',
        offset: 5,
        reset: false,
        exists: true,
        hasMore: false,
        ended: true,
        ...(kind === 'screen' ? { generation: 'file-version' } : {}),
      }),
    ).toBe(true);
    expect(Value.Check(schema as TSchema, { chunk: 'aGVsbG8=', offset: 5 })).toBe(false);
    const offset = contract.parameters?.find(({ name }) => name === 'from')?.schema;
    expect(offset).toBeDefined();
    expect(Value.Check(offset!, 0)).toBe(true);
    expect(Value.Check(offset!, -1)).toBe(false);
    expect(Value.Check(offset!, 1.5)).toBe(false);
  });

  it('mounts every route the contract declares at session scope', async () => {
    await expect(
      assertContractSurface({
        contract: apiContracts,
        scope: 'session',
        apis: await mountedApis(),
        mount: {
          sessionId: SESSION_ID,
          cwd: '/repo',
          environment: { PO_SESSION_TEMP_DIR: process.env[PI_CODING_AGENT_DIR_ENV] },
        },
      }),
    ).resolves.toBeUndefined();
  });
});
