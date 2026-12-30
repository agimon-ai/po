// Copied into the isolated npm consumer. Resolve only installed public packages and bins.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, get } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodePlatformLive, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  createDevProxyStoreAsync,
  createRemoteAccessStoreAsync,
  createRemoteRuntime,
  defaultRemoteStateDir,
} from '@agimon-ai/po-remote';
import { Effect } from 'effect';

const root = process.cwd();
const home = process.env.PO_HOME;
const bin = path.join(path.dirname(fileURLToPath(import.meta.resolve('@agimon-ai/po-cli/package.json'))), 'dist/bin');
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
execFileSync('git', ['init', '-q'], { cwd: workspace });
execFileSync(process.execPath, [path.join(bin, 'cli.mjs'), 'init']);
const agent = process.env.PI_CODING_AGENT_DIR;
fs.mkdirSync(agent, { recursive: true });
fs.writeFileSync(
  path.join(agent, 'models.json'),
  JSON.stringify({
    providers: {
      unused: {
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        apiKey: 'unused',
        models: [{ id: 'unused' }],
      },
    },
  }),
);
fs.writeFileSync(
  path.join(home, 'presets.yaml'),
  'defaultPreset: bare\npreset:\n  bare:\n    description: Isolated probe.\n    layers: []\n',
);
const port = async () => {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const value = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return value;
};
const [webPort, headlessPort] = await Promise.all([port(), port()]);
fs.writeFileSync(
  path.join(home, 'config.yaml'),
  'models:\n  default: unused/unused\nweb:\n  port: ' + webPort + '\n  headlessPort: ' + headlessPort + '\n',
);
const backend = 'http://127.0.0.1:' + headlessPort;
const web = 'http://127.0.0.1:' + webPort;
const token = path.join(root, 'token');
const fixture = 'fixture';
fs.writeFileSync(token, fixture, { mode: 0o600 });
const headers = { authorization: `Bearer ${fixture}` };
/**
 * @template T
 * @param {string[]} args
 * @param {string} url
 * @param {(output: () => string) => Promise<T>} check
 */
async function launch(args, url, check) {
  const child = spawn(process.execPath, args, { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += chunk;
    });
  try {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      const ready = await fetch(url, { headers, signal: AbortSignal.timeout(1000) }).then(
        (r) => r.ok,
        () => false,
      );
      if (ready) return await check(() => output);
      await delay(100);
    }
    throw new Error('Startup failed: ' + output);
  } finally {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    try {
      assert.deepEqual(await exited, [0, null], output);
    } finally {
      clearTimeout(timer);
    }
  }
}
// Seed one legitimate dormant session using the installed CLI, then change only its disposable schema marker.
const { sessionId, workspaceId } = await launch(
  [path.join(bin, 'serve.mjs'), '--auth-token-file', token, '--web', String(headlessPort)],
  backend + '/api/workspaces',
  async () => {
    const { workspaces } = await (await fetch(backend + '/api/workspaces', { headers })).json();
    const workspaceId = workspaces[0].id;
    const { sessions } = await (
      await fetch(backend + '/api/workspaces/' + encodeURIComponent(workspaceId) + '/sessions', { headers })
    ).json();
    return { sessionId: sessions[0].id, workspaceId };
  },
);
/**
 * @template T
 * @param {string} name
 * @param {(db: DatabaseSync) => T} operation
 */
function withDatabase(name, operation) {
  const matches = fs.readdirSync(home, { recursive: true }).filter((file) => path.basename(file) === name);
  assert.equal(
    matches.length,
    1,
    name + ': ' + fs.readdirSync(home, { recursive: true }).filter((file) => file.endsWith('.sqlite')),
  );
  const db = new DatabaseSync(path.join(home, matches[0]));
  try {
    return operation(db);
  } finally {
    db.close();
  }
}
withDatabase(sessionId + '.sqlite', (db) => db.exec('UPDATE durable_schema SET version = 999999'));
withDatabase('po.sqlite', (db) =>
  db
    .prepare(
      "INSERT INTO agimon_ai_po_network_32181186_reports (report_key,parent_session_id,workspace_id,state,outcome,reported_at,updated_at) VALUES (?,?,?,'reported','done',?,?)",
    )
    .run(fixture, sessionId, workspaceId, Date.now(), Date.now()),
);
await launch([process.argv[2]], web + '/api/health', async (output) => {
  assert.equal((await fetch(backend + '/api/workspaces')).status, 401);
  await Promise.all([delay(32000), verifyLoopbackTunnel()]);
  const history = output()
    .split('\n')
    .filter((line) => line.includes(sessionId));
  assert.equal(history.filter((line) => line.includes('automatic recovery paused')).length, 1, output());
  assert.equal(history.filter((line) => line.includes(': opening.')).length, 1, output());
  assert.equal(
    withDatabase(
      'po.sqlite',
      (db) =>
        db.prepare('SELECT state FROM agimon_ai_po_network_32181186_reports WHERE report_key=?').get(fixture).state,
    ),
    'reported',
  );
  assert.ok((await fetch(web + '/api/health')).ok);
});
for (const origin of [backend, web])
  await assert.rejects(fetch(origin + '/api/health'), (error) => error.cause?.code === 'ECONNREFUSED');

// Exercise the installed gateway on its real loopback listener, without an external tunnel binary.
async function verifyLoopbackTunnel() {
  const host = 'packed.example.com';
  const origin = 'https://' + host;
  const notices = [];
  const started = Promise.withResolvers();
  const before = Promise.withResolvers();
  const during = Promise.withResolvers();
  const remotePlatform = createNodePlatform();
  const remoteFiles = remotePlatform.env(path.join(root, 'remote'));
  const remoteOptions = {
    path: remotePlatform.path,
    stateDir: defaultRemoteStateDir(remotePlatform.path, path.join(root, 'remote'), {}),
  };
  const gateway = createRemoteRuntime({
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    path: createNodePlatform().path,
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    remoteAccessStore: await createRemoteAccessStoreAsync(remoteFiles, remoteOptions, BACKGROUND_CONTEXT),
    devProxyStore: await createDevProxyStoreAsync(remoteFiles, remoteOptions, BACKGROUND_CONTEXT),
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    homeDirectory: path.join(root, 'remote'),
    registrationToken: fixture,
    bundleTrust: () => undefined,
    onNotice: (notice) => notices.push(notice),
    acceptProtocol: () => false,
    forward: async () => new Response(null, { status: 500 }),
    launchTunnel: async ({ acceptOrigin }) => {
      acceptOrigin?.(origin);
      return { ok: true, publicOrigin: origin, stop: async () => undefined };
    },
    publicAuth: {
      issuer: () => origin,
      fetch: async (request) => {
        const early = request.url.endsWith('/before');
        if (early) {
          started.resolve();
          await once(request.signal, 'abort');
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('first'));
            },
            cancel() {
              (early ? before : during).resolve();
            },
          }),
        );
      },
    },
  });
  const timer = AbortSignal.timeout(10000);
  try {
    assert.deepEqual(await gateway.remote.enable(), { ok: true });
    const request = (stage) =>
      get({
        host: '127.0.0.1',
        port: gateway.remote.tunnelPort(),
        path: '/api/auth/' + stage,
        headers: { host, origin },
        agent: false,
      });
    const early = request('before');
    early.on('error', (error) => {
      if (error.code !== 'ECONNRESET') started.reject(error);
    });
    await Promise.race([
      started.promise,
      once(timer, 'abort').then(() => {
        throw new Error('No tunnel request');
      }),
    ]);
    early.destroy();
    const stream = request('during');
    const [response] = await once(stream, 'response', { signal: timer });
    assert.equal(response.statusCode, 200);
    await once(response, 'data', { signal: timer });
    response.destroy();
    await Promise.race([
      Promise.all([before.promise, during.promise]),
      once(timer, 'abort').then(() => {
        throw new Error('Uncancelled tunnel response: ' + notices);
      }),
    ]);
  } finally {
    await gateway.close();
  }
  assert.deepEqual(
    notices.filter((n) => n.includes('tunnel request failed')),
    [],
  );
}
