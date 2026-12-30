// Local cold-start proxy only: process launch through workerd ready, then an isolate heap sample.
// No deployed bindings or requests. Do not use this to claim live peak RAM under load.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

import budget from '../budgets/bundle.json' with { type: 'json' };

// Use exactly the binary backing this package's local Wrangler test harness.
const wrangler = createRequire(createRequire(import.meta.url).resolve('wrangler'));
const workerd = createRequire(wrangler.resolve('miniflare'))('workerd').default;
const dist = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(), 'po-cold-'));

function config(worker) {
  const { compatibility_date, compatibility_flags } = JSON.parse(
    readFileSync(join(dist, 'wrangler.' + worker + '.json'), 'utf8'),
  );
  const entry = worker + '.js';
  // Flat chunks from the hosted split build. Include lazy imports but not other Workers' modules.
  const files = new Set([entry]);
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const source = readFileSync(join(dist, file), 'utf8');
    for (const match of source.matchAll(
      /(?:^(?:import|export)\s*(?:[^"';]*?\sfrom\s*)?|\bimport\s*\(\s*)["']\.\/([\w.-]+\.(?:js|wasm))["']/gm,
    ))
      if (existsSync(join(dist, match[1]))) files.add(match[1]);
  }
  const modules = [...files].map((file) => {
    const type = file.endsWith('.wasm') ? 'wasm' : 'esModule';
    return '(name="' + file + '",' + type + '=embed "dist/' + file + '")';
  });
  return (
    'using Workerd = import "/workerd/workerd.capnp"; const config :Workerd.Config = (services=[(name="probe",worker=(compatibilityDate=' +
    JSON.stringify(compatibility_date) +
    ', compatibilityFlags=' +
    JSON.stringify(
      compatibility_flags.filter((flag) => flag !== 'nodejs_compat' || compatibility_date < '2026-08-04'),
    ) +
    ',modules=[' +
    modules.join(',') +
    ']))], sockets=[(name="http",address="127.0.0.1:0",http=(),service="probe")]);'
  );
}

async function memory(port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/probe');
  const signal = AbortSignal.timeout(5000);
  try {
    await once(ws, 'open', { signal });
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.getHeapUsage' }));
    const [message] = await once(ws, 'message', { signal });
    const { result } = JSON.parse(message.data);
    const bytes = result.usedSize + result.backingStorageSize;
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error('Invalid heap sample: ' + message.data);
    return bytes;
  } finally {
    if (ws.readyState !== WebSocket.CLOSED) {
      const closed = once(ws, 'close', { signal: AbortSignal.timeout(5000) });
      ws.close();
      await closed;
    }
  }
}

async function coldStart() {
  const start = performance.now();
  const child = spawn(workerd, ['serve', '--control-fd=3', '--inspector-addr=127.0.0.1:0', 'probe.capnp'], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    timeout: 15000,
    killSignal: 'SIGKILL',
  });
  const exit = once(child, 'exit');
  let sample, code, signal;
  try {
    let port, ms;
    for await (const line of createInterface({ input: child.stdio[3] })) {
      const event = JSON.parse(line);
      if (event.event === 'listen-inspector') port = event.port;
      if (event.event === 'listen') ms = performance.now() - start;
      if (port && ms) {
        sample = { ms, bytes: await memory(port) };
        break;
      }
    }
  } finally {
    child.kill();
    [code, signal] = await exit;
  }
  if (signal ? signal !== 'SIGTERM' : code !== 0)
    throw new Error('workerd probe exited abnormally: ' + (signal ?? code));
  if (!sample) throw new Error('workerd stopped before ready');
  return sample;
}

try {
  symlinkSync(dist, join(dir, 'dist'), 'dir');
  const report = {};
  for (const worker of Object.keys(budget.workers)) {
    writeFileSync(join(dir, 'probe.capnp'), config(worker));
    const startupMs = [];
    let peakBytes = 0;
    for (let i = 0; i < 20; i++) {
      const { ms, bytes } = await coldStart();
      startupMs.push(Number(ms.toFixed(3)));
      peakBytes = Math.max(peakBytes, bytes);
    }
    report[worker] = { startupMs, peakBytes };
  }
  console.log(JSON.stringify(report));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
