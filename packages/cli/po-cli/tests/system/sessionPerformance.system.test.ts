import { appendFileSync, globSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import * as telemetry from '@agimon-ai/po-core/serverTelemetry';
import { expect, it, vi } from 'vitest';

import * as servers from '../../src/builders/server/headlessServer';
import { runServerRuntime } from '../../src/builders/server/runtime';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';
import { startScriptedModel } from './support/scriptedModel';

const output = process.env.PO_SESSION_PERF_OUTPUT;
for (const workspaces of [1, 4])
  for (const population of ['live', 'mixed', 'dormant']) {
    it.runIf(Boolean(output))(
      'benchmarks workspace POST: ' + population + ' across ' + workspaces + ' workspaces',
      async () => {
        const events = new Map<string, unknown>();
        const create = telemetry.createServerTelemetry;
        const observe = vi.spyOn(telemetry, 'createServerTelemetry').mockImplementation((options) => {
          const sink = create(options);
          const record = sink.recordEvent.bind(sink);
          sink.recordEvent = (name, fields) => {
            if (name === 'po_server.session_open') events.set(String(fields?.session_id), fields);
            return record(name, fields);
          };
          return sink;
        });
        const root = mkdtempSync(join(tmpdir(), 'copilot-memory-'));
        const cwd = join(root, 'workspace');
        const pi = join(root, '.po', 'agent');
        const tokenFile = join(root, 'token');
        mkdirSync(join(cwd, '.po'), { recursive: true });
        mkdirSync(pi, { recursive: true });
        vi.stubEnv('HOME', root);
        vi.stubEnv('PI_CODING_AGENT_DIR', pi);
        // Resolve the real preset against this checkout without fetching or syncing packages.
        const roots = new Map<string, string>();
        for (const file of globSync(['../../../packages/*/*/package.json', '../../../layers/*/*/package.json'])) {
          const { name } = JSON.parse(readFileSync(file, 'utf8')) as { name: string };
          roots.set(name, resolve(file, '..'));
        }
        const presets = readFileSync(resolve('../../../.po/presets.yaml'), 'utf8').replace(
          /@agimon-ai\/po-[\w-]+/g,
          (name) => roots.get(name) ?? name,
        );
        writeFileSync(join(root, '.po/presets.yaml'), presets);
        writeFileSync(tokenFile, 'probe-token', { mode: 0o600 });
        const model = await startScriptedModel([{ content: 'ok' }]);
        const provider = {
          baseUrl: model.baseUrl,
          api: 'openai-completions',
          apiKey: 'test',
          models: [
            {
              id: 'probe',
              name: 'Probe',
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              input: ['text', 'image'],
              contextWindow: 2000000,
              maxTokens: 8192,
            },
          ],
        };
        writeFileSync(join(pi, 'models.json'), JSON.stringify({ providers: { scripted: provider } }));
        writeFileSync(join(root, '.po/config.yaml'), 'models:\n  default: scripted/probe\n');
        writeFileSync(join(root, '.po/domains.yaml'), 'domains: {default: {plugins: []}}\n');
        const stop = new AbortController();
        const listen = servers.serveHeadlessServer;
        type Listening = Parameters<typeof listen>[0] & { url: string };
        let notify!: (value: Listening) => void;
        const ready = new Promise<Listening>((resolve) => {
          notify = resolve;
        });
        const spy = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async (options) => {
          const server = await listen(options);
          notify({ ...options, url: server.url });
          return server;
        });
        const running = runServerRuntime(
          { noSession: true, tokenFile, launchArgs: ['--preset', 'copilot'], sessionName: 'probe', webPort: 0 },
          {
            cwd,
            environment: { HOME: root, PI_CODING_AGENT_DIR: pi, PO_AUTO_SYNC: '0', PATH: process.env.PATH },
            signal: stop.signal,
            notice: (message) => {
              if (/failed|error/i.test(message)) process.stderr.write(`${message}\n`);
            },
            resolveHarnessOptions,
          },
        );
        try {
          const { headlessHub: hub, url } = await Promise.race([
            ready,
            running.then((): never => {
              throw new Error('Server stopped before listening');
            }),
          ]);
          const paths = Array.from({ length: workspaces }, (_, i) => (i === 0 ? cwd : join(root, 'workspace' + i)));
          for (const path of paths) mkdirSync(join(path, '.po'), { recursive: true });
          const ids: string[] = [];
          // Let plugin refreshes finish before disposing their session scope. Keep
          // fixture admission, first open and teardown outside the POST timer.
          const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 100));
          let workspaceId = '';
          for (const count of [1, 100, 200]) {
            while (ids.length < count) {
              const i = ids.length;
              const { sessionId } = await hub.sessionService.create({
                cwd: paths[i % workspaces]!,
                name: 'Seed ' + i,
                selection: { preset: 'copilot' },
              });
              const admitted = hub.session(sessionId)?.workspaceId;
              if (!admitted) throw new Error('Seed session missing workspace');
              if (!i) workspaceId = admitted;
              ids.push(sessionId);
              const dormant =
                population === 'dormant' || (population === 'mixed' && Math.floor(i / workspaces) % 2 === 1);
              if (dormant || i < workspaces) await settle();
              if (dormant) await hub.closeSession(sessionId, { keepDormant: true });
            }
            const live = ids.filter((id) => hub.sessionService.isLive(id)).length;
            for (let sample = 0; sample < 6; sample++) {
              const start = performance.now();
              const response = await fetch(url + '/api/workspaces/' + workspaceId + '/sessions', {
                method: 'POST',
                headers: { authorization: 'Bearer probe-token', 'content-type': 'application/json' },
                body: JSON.stringify({ name: 'Probe' }),
              });
              const body = await response.text();
              const ms = performance.now() - start;
              expect(response.status, body).toBe(201);
              const { sessionId } = JSON.parse(body);
              expect(events.has(sessionId), body).toBe(true);
              appendFileSync(
                output!,
                JSON.stringify({
                  workspaces,
                  population,
                  count,
                  live,
                  sample,
                  ms,
                  posts: 1,
                  event: events.get(sessionId),
                  coldOpen: sample === 0 && count === 1 ? events.get(ids[0]!) : undefined,
                }) + '\n',
              );
              await settle();
              await hub.closeSession(sessionId);
            }
          }
          for (const id of ids) if (hub.sessionService.isLive(id)) await hub.closeSession(id);
        } finally {
          stop.abort();
          spy.mockRestore();
          observe.mockRestore();
          await Promise.all([running, model.close()]);
          vi.unstubAllEnvs();
          rmSync(root, { recursive: true, force: true });
        }
      },
      1800000,
    );
  }
