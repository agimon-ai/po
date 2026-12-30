import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { PO_DB_FILE } from '@agimon-ai/po-db';
import { expect, it, vi } from 'vitest';

import * as servers from '../../src/builders/server/headlessServer';
import { runServerRuntime } from '../../src/builders/server/runtime';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';

type Host = Parameters<typeof servers.serveHeadlessServer>[0] & { url: string };

it('arms a coordinator through the role API, preserves its deadline across host restart and cancels it on Session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'po-coordinator-wake-'));
  const cwd = join(root, 'workspace');
  const pi = join(root, '.po', 'agent');
  const tokenFile = join(root, 'token');
  mkdirSync(join(cwd, '.po'), { recursive: true });
  mkdirSync(pi, { recursive: true });
  vi.stubEnv('HOME', root);
  vi.stubEnv('PI_CODING_AGENT_DIR', pi);
  writeFileSync(tokenFile, 'test-token', { mode: 0o600 });
  writeFileSync(
    join(root, '.po/presets.yaml'),
    '{default: {packages: []}, defaultPreset: bare, preset: {bare: {description: Fixture, layers: []}}}',
  );
  writeFileSync(join(root, '.po/domains.yaml'), 'domains: {default: {plugins: []}}');
  writeFileSync(
    join(pi, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: 'http://127.0.0.1:1',
          api: 'openai-completions',
          apiKey: 'test',
          models: [{ id: 'probe', name: 'Probe' }],
        },
      },
    }),
  );
  writeFileSync(join(root, '.po/config.yaml'), 'models: {default: fixture/probe}');
  async function withHost<T>(check: (host: Host) => Promise<T>) {
    const stop = new AbortController();
    const listen = servers.serveHeadlessServer;
    const ready = Promise.withResolvers<Host>();
    const spy = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async (options) => {
      const server = await listen(options);
      ready.resolve({ ...options, url: server.url });
      return server;
    });
    const running = runServerRuntime(
      { noSession: true, tokenFile, launchArgs: ['--preset', 'bare'], sessionName: 'fixture', webPort: 0 },
      {
        cwd,
        environment: { HOME: root, PI_CODING_AGENT_DIR: pi, PO_AUTO_SYNC: '0', PATH: process.env.PATH },
        signal: stop.signal,
        notice: () => {},
        resolveHarnessOptions,
      },
    );
    try {
      const host = await Promise.race([
        ready.promise,
        running.then((): never => {
          throw new Error('Server stopped before listening');
        }),
      ]);
      return await check(host);
    } finally {
      stop.abort();
      spy.mockRestore();
      await running;
    }
  }
  const deadlines = (workspaceId: string, sessionId: string) => {
    const db = new DatabaseSync(join(root, '.po', ...PO_DB_FILE), { readOnly: true });
    try {
      return db
        .prepare(
          'SELECT slot, at, request_id FROM agimon_ai_po_wake_11ff0cda_deadlines WHERE workspace_id = ? AND session_id = ?',
        )
        .all(workspaceId, sessionId);
    } finally {
      db.close();
    }
  };
  const reminder = (workspaceId: string, sessionId: string) =>
    deadlines(workspaceId, sessionId).find((row) => row.slot === 'reminder');
  async function role(
    host: Host,
    workspaceId: string,
    sessionId: string,
    coordinator: boolean,
    expectedCoordinatorSessionIds: string[],
  ) {
    const response = await fetch(host.url + '/api/workspaces/' + workspaceId + '/sessions/' + sessionId + '/role', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        coordinator,
        assistant: coordinator,
        expectedCoordinatorSessionIds,
      }),
    });
    expect(response.status, await response.text()).toBe(200);
  }
  try {
    const { workspaceId, sessionId, armed } = await withHost(async (host) => {
      const { sessionId } = await host.headlessHub.sessionService.create({
        cwd,
        name: 'Fixture',
        selection: { preset: 'bare' },
      });
      const workspaceId = host.headlessHub.session(sessionId)!.workspaceId!;
      expect(deadlines(workspaceId, sessionId)).toEqual([]);
      await role(host, workspaceId, sessionId, true, []);
      await expect
        .poll(() => reminder(workspaceId, sessionId))
        .toMatchObject({ slot: 'reminder', at: expect.any(Number), request_id: expect.any(String) });
      const armed = reminder(workspaceId, sessionId);
      expect(armed?.at).toBeGreaterThan(Date.now());
      return { workspaceId, sessionId, armed };
    });
    await withHost(async (host) => {
      expect(reminder(workspaceId, sessionId)).toEqual(armed);
      await role(host, workspaceId, sessionId, false, [sessionId]);
      await expect.poll(() => deadlines(workspaceId, sessionId)).toEqual([]);

      // Legacy coordinators have provenance but no trusted assistant marker.
      const legacy = await host.headlessHub.sessionService.create({
        cwd,
        name: 'Legacy',
        selection: { preset: 'bare' },
        sessionProvenance: 'coordinator',
      });
      expect(host.headlessHub.session(legacy.sessionId)?.bot).toBeUndefined();
      expect(deadlines(workspaceId, legacy.sessionId)).toEqual([]);
      await role(host, workspaceId, legacy.sessionId, true, [legacy.sessionId]);
      await expect.poll(() => reminder(workspaceId, legacy.sessionId)).toBeDefined();
    });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);
