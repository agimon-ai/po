import path from 'node:path';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import { createDirectHarnessRuntime } from '@agimon-ai/po-core/server';
import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol } from '@agimon-ai/po-transport';
import type { Models } from '@earendil-works/pi-ai';
import { vi } from 'vitest';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';
import { createSessionShares } from '../../src/builders/server/hostTeam';

export async function nodeChat(
  home: string,
  issuer: string,
  { workspaceId = 'workspace', org = 'personal-org', owner = 'owner', guest = 'guest' } = {},
) {
  const platform = createNodePlatform({
    homeDirectory: home,
    sessionsRoot: path.join(home, 'sessions'),
    historyOwnership: createHistoryOwnership(),
  });
  const hub = createHeadlessHub({ platform, manager: { closeSession: vi.fn() } as never });
  const sessionId = 'room';
  const record = { sessionId, workspaceId, cwd: home, name: 'Private journal', createdAt: '2026-01-01' };
  let stored = [record];
  const sessionShares = createSessionShares(
    {
      list: () => stored,
      add(next) {
        stored = [next];
        return true;
      },
    },
    () => stored,
  );
  const models = {
    getModels: () => [],
    getAvailable: async () => [],
    getModel: () => undefined,
    getAuth: vi.fn(),
    streamSimple: vi.fn(),
  } as unknown as Models;
  const runtime = await createDirectHarnessRuntime({ platform, cwd: home, sessionId, models });
  const prompt = vi.spyOn(runtime, 'submitPrompt');
  const host = {
    runtime,
    preparePackages: async () => {},
    activatePackages: async () => {},
    canDispatch: () => true,
    onPresentationFrame: () => () => {},
    respondToExtensionUi: () => false,
    dispose: () => runtime.dispose(),
  } as unknown as HeadlessSessionHost;
  hub.register({ ...record, id: sessionId, startedBy: { issuer, subject: owner, org }, host });
  await hub.serveScope({ scope: 'workspace', workspaceId, workspaceRoot: home, onNotice: vi.fn() });
  const team = {
    issuer,
    org,
    size: 2,
    role: (subject: string) => (subject === owner ? 'owner' : subject === guest ? 'member' : undefined),
  };
  const token = 'internal-only';
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token,
    teamMode: () => true,
    teamMember: (p) => p.issuer === issuer && p.org === org && !!team.role(p.subject),
    sessionShares,
  });
  // Hold the final bytes after proof verification so revocation races the real
  // handler's body read, not the start of the next observation poll.
  let gate: Promise<void> | undefined;
  return {
    hub,
    team,
    promptCount: () => prompt.mock.calls.length,
    holdObservation() {
      const get = vi.spyOn(sessionShares, 'get');
      let resume!: () => void;
      gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      return {
        started: () =>
          vi.waitFor(() => {
            if (!get.mock.calls.length) throw new Error('Observation did not reach session admission');
          }),
        resume,
      };
    },
    async close() {
      await server.close();
      await runtime.dispose();
    },
    forward(request: Request) {
      const headers = new Headers(request.headers);
      headers.set('x-po-token', token);
      if (gate && request.url.endsWith('/observe') && request.body) {
        const paused = gate;
        gate = undefined;
        const body = request.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk, controller) {
              controller.enqueue(chunk.slice(0, 1));
              await paused;
              controller.enqueue(chunk.slice(1));
            },
          }),
        );
        const init: RequestInit = { body, duplex: 'half' };
        request = new Request(request, init);
      }
      return fetch(
        new URL(new URL(request.url).pathname, server.url),
        new Request(request, { headers, redirect: 'manual' }),
      );
    },
    share(view: string[], interact: string[], subject = owner) {
      return fetch(server.url + '/api/workspaces/' + workspaceId + '/sessions/room/access', {
        method: 'PUT',
        headers: {
          authorization: 'Bearer ' + token,
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-device-id': subject,
          'x-po-api-caller-step-up': 'not-required',
          'x-po-api-caller-access': 'member',
          'x-po-api-caller-federation': JSON.stringify({
            principal: { issuer, subject },
            org,
            device: { keyId: 'account' },
          }),
        },
        body: JSON.stringify({ visibility: 'private', view, interact }),
      });
    },
  };
}
