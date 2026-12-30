import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import WebSocket, { WebSocketServer } from 'ws';

import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import type { WebServer } from '../../src/types/bridge';
import {
  computeComponentDelta,
  computeProcessDelta,
  createProcessTelemetrySampler,
  emptyComponentCounters,
  type ObservedComponentCounters,
  type ProcessTelemetrySampler,
  type ScenarioBaselineResult,
  summarizeLatencies,
  type TelemetryComponent,
  type WorkloadBaselineReport,
  type WorkloadScenarioName,
} from './workloadTelemetry';

const SYNTHETIC_FRAME_BYTES = Buffer.alloc(1024, 0x41);
const SYNTHETIC_FRAME_BASE64 = SYNTHETIC_FRAME_BYTES.toString('base64');
const HEADLESS_CREDENTIAL = 'soak-loopback-fixture';
const DEFAULT_SOCKET_TIMEOUT_MS = 5_000;

export interface WorkloadOptions {
  idleDurationMs?: number;
  activeIterations?: number;
  concurrentSessions?: number;
  concurrentMessagesPerSession?: number;
  reconnectCycles?: number;
  workspaceCycles?: number;
  settleMs?: number;
  socketTimeoutMs?: number;
}

export interface ResolvedWorkloadOptions {
  idleDurationMs: number;
  activeIterations: number;
  concurrentSessions: number;
  concurrentMessagesPerSession: number;
  reconnectCycles: number;
  workspaceCycles: number;
  settleMs: number;
  socketTimeoutMs: number;
}

export function resolveWorkloadOptions(overrides: WorkloadOptions = {}): ResolvedWorkloadOptions {
  const envMs = Number.parseInt(process.env.PO_WEB_SOAK_DURATION_MS ?? '', 10);
  const defaultIdle = Number.isFinite(envMs) && envMs > 0 ? envMs : 250;
  return {
    idleDurationMs: overrides.idleDurationMs ?? defaultIdle,
    activeIterations: overrides.activeIterations ?? 20,
    concurrentSessions: overrides.concurrentSessions ?? 8,
    concurrentMessagesPerSession: overrides.concurrentMessagesPerSession ?? 5,
    reconnectCycles: overrides.reconnectCycles ?? 10,
    workspaceCycles: overrides.workspaceCycles ?? 12,
    settleMs: overrides.settleMs ?? 50,
    socketTimeoutMs: overrides.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS,
  };
}

interface WorkloadHarness {
  rootDir: string;
  assetsDir: string;
  upstreamUrl: string;
  upstreamPort: number;
  presentation: WebServer;
  sampler: ProcessTelemetrySampler;
  components: Record<TelemetryComponent, ObservedComponentCounters>;
  activeUpstreamSockets: Set<WebSocket>;
  activeFrontendSockets: Set<WebSocket>;
  wsUrl(): string;
  openTrackedSocket(timeoutMs: number): Promise<WebSocket>;
  closeTrackedSocket(socket: WebSocket, timeoutMs: number): Promise<void>;
  restartUpstream(): Promise<{ recoveryMs: number; generation: number }>;
  dispose(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function listen(server: Server, port: number): Promise<{ url: string; port: number }> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Loopback fixture server did not expose a TCP address.'));
        return;
      }
      resolve({ url: `http://127.0.0.1:${String(address.port)}`, port: address.port });
    });
  });
}

function closeHttpServer(server: Server, timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out closing HTTP server after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();
    server.close((error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

function closeWsServer(server: WebSocketServer, timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve();
    }, timeoutMs);
    timer.unref();
    for (const client of server.clients) {
      client.terminate();
    }
    server.close(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}

function openWebSocket(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener('open', onOpen);
      socket.removeListener('error', onError);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.terminate();
      reject(new Error(`Timed out opening WebSocket after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onOpen = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    socket.once('open', onOpen);
    socket.once('error', onError);
  });
}

function closeWebSocket(socket: WebSocket, timeoutMs: number): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('close', finish);
      socket.removeListener('error', finish);
      resolve();
    };
    const timer = setTimeout(() => {
      socket.terminate();
      finish();
    }, timeoutMs);
    timer.unref();
    socket.once('close', finish);
    socket.once('error', finish);
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  });
}

function sendAndWaitEcho(socket: WebSocket, payload: string, timeoutMs: number): Promise<number> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener('message', onMessage);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for WebSocket echo after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();
    const onMessage = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(performance.now() - started);
    };
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('WebSocket closed before echo response arrived.'));
    };
    socket.once('message', onMessage);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.send(payload);
  });
}

async function createUpstreamServer(
  components: Record<TelemetryComponent, ObservedComponentCounters>,
  activeUpstreamSockets: Set<WebSocket>,
  generation: number,
  port: number,
): Promise<{ server: Server; wss: WebSocketServer; url: string; port: number }> {
  const server = createServer((request, response) => {
    components.headless_worker.httpRequests += 1;
    if (request.url === '/__po/register') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, generation }));
      return;
    }
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, generation }));
      return;
    }
    if (request.url === '/api/browse/frame') {
      components.headless_worker.syntheticFrameBytes += SYNTHETIC_FRAME_BYTES.byteLength;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          ok: true,
          generation,
          bytes: SYNTHETIC_FRAME_BYTES.byteLength,
          data: SYNTHETIC_FRAME_BASE64,
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket) => {
    activeUpstreamSockets.add(socket);
    components.headless_worker.activeSockets = activeUpstreamSockets.size;
    socket.on('message', (message) => {
      components.headless_worker.wsMessages += 1;
      socket.send(message);
    });
    socket.on('close', () => {
      activeUpstreamSockets.delete(socket);
      components.headless_worker.activeSockets = activeUpstreamSockets.size;
    });
    socket.on('error', () => {
      activeUpstreamSockets.delete(socket);
      components.headless_worker.activeSockets = activeUpstreamSockets.size;
    });
  });
  const bound = await listen(server, port);
  return { server, wss, url: bound.url, port: bound.port };
}

async function createWorkloadHarness(): Promise<WorkloadHarness> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-web-soak-'));
  const assetsDir = path.join(rootDir, 'assets');
  await fs.mkdir(path.join(assetsDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(assetsDir, 'index.html'), '<!doctype html><title>soak</title>');
  await fs.writeFile(path.join(assetsDir, 'assets', 'app.js'), 'globalThis.soak = true;');

  const components: Record<TelemetryComponent, ObservedComponentCounters> = {
    presentation: emptyComponentCounters(),
    headless_worker: emptyComponentCounters(),
    frontend: emptyComponentCounters(),
  };
  const activeUpstreamSockets = new Set<WebSocket>();
  const activeFrontendSockets = new Set<WebSocket>();
  const sampler = createProcessTelemetrySampler();
  let generation = 1;
  let upstream = await createUpstreamServer(components, activeUpstreamSockets, generation, 0);

  const presentation = await serveWeb({
    port: 0,
    host: '127.0.0.1',
    assetsDir,
    headlessUrl: upstream.url,
    headlessToken: HEADLESS_CREDENTIAL,
    onNotice: () => undefined,
    webHost: createNodeWebServerHost(),
  });

  return {
    rootDir,
    assetsDir,
    get upstreamUrl(): string {
      return upstream.url;
    },
    get upstreamPort(): number {
      return upstream.port;
    },
    presentation,
    sampler,
    components,
    activeUpstreamSockets,
    activeFrontendSockets,
    wsUrl(): string {
      return `${presentation.url.replace(/^http/, 'ws')}/api/ws`;
    },
    async openTrackedSocket(timeoutMs: number): Promise<WebSocket> {
      const socket = await openWebSocket(`${presentation.url.replace(/^http/, 'ws')}/api/ws`, timeoutMs);
      activeFrontendSockets.add(socket);
      components.frontend.activeSockets = activeFrontendSockets.size;
      socket.once('close', () => {
        activeFrontendSockets.delete(socket);
        components.frontend.activeSockets = activeFrontendSockets.size;
      });
      socket.on('error', () => {
        activeFrontendSockets.delete(socket);
        components.frontend.activeSockets = activeFrontendSockets.size;
      });
      return socket;
    },
    async closeTrackedSocket(socket: WebSocket, timeoutMs: number): Promise<void> {
      try {
        await closeWebSocket(socket, timeoutMs);
      } finally {
        activeFrontendSockets.delete(socket);
        components.frontend.activeSockets = activeFrontendSockets.size;
      }
    },
    async restartUpstream(): Promise<{ recoveryMs: number; generation: number }> {
      const started = performance.now();
      const targetPort = upstream.port;
      await closeWsServer(upstream.wss);
      await closeHttpServer(upstream.server);
      generation += 1;
      // Rebind to the same loopback port so presentation continues proxying to the new upstream generation.
      upstream = await createUpstreamServer(components, activeUpstreamSockets, generation, targetPort);
      const recoveryMs = performance.now() - started;
      components.headless_worker.workerGeneration = generation;
      components.headless_worker.workerRecoveryMs = Number(recoveryMs.toFixed(3));
      components.presentation.workerGeneration = generation;
      components.presentation.workerRecoveryMs = Number(recoveryMs.toFixed(3));
      return { recoveryMs, generation };
    },
    async dispose(): Promise<void> {
      for (const socket of activeFrontendSockets) {
        socket.terminate();
      }
      activeFrontendSockets.clear();
      components.frontend.activeSockets = 0;
      await presentation.close();
      await closeWsServer(upstream.wss);
      await closeHttpServer(upstream.server);
      sampler.dispose();
      await fs.rm(rootDir, { recursive: true, force: true });
    },
  };
}

function snapshotComponents(
  components: Record<TelemetryComponent, ObservedComponentCounters>,
): Record<TelemetryComponent, ObservedComponentCounters> {
  return {
    presentation: { ...components.presentation },
    headless_worker: { ...components.headless_worker },
    frontend: { ...components.frontend },
  };
}

async function runScenario(
  scenario: WorkloadScenarioName,
  options: ResolvedWorkloadOptions,
  execute: (
    harness: WorkloadHarness,
    latencies: number[],
  ) => Promise<{ operations: number; errors: number; notes: string[] }>,
): Promise<ScenarioBaselineResult> {
  const harness = await createWorkloadHarness();
  try {
    const latencies: number[] = [];
    const baselineProcess = harness.sampler.sampleProcess(scenario, 'baseline');
    const baselineComponents = snapshotComponents(harness.components);
    const started = performance.now();
    const { operations, errors, notes } = await execute(harness, latencies);
    const afterProcess = harness.sampler.sampleProcess(scenario, 'after_workload');
    const afterComponents = snapshotComponents(harness.components);
    await sleep(options.settleMs);
    const settledProcess = harness.sampler.sampleProcess(scenario, 'settled');
    const settledComponents = snapshotComponents(harness.components);
    const durationMs = Number((performance.now() - started).toFixed(2));
    return {
      scenario,
      measurementMode: 'single_process_loopback_fixture',
      durationMs,
      operations,
      errors,
      latencyMs: summarizeLatencies(latencies),
      process: {
        baseline: baselineProcess,
        afterWorkload: afterProcess,
        settled: settledProcess,
        delta: computeProcessDelta(baselineProcess, settledProcess),
      },
      components: {
        presentation: {
          baseline: baselineComponents.presentation,
          afterWorkload: afterComponents.presentation,
          settled: settledComponents.presentation,
          delta: computeComponentDelta(baselineComponents.presentation, settledComponents.presentation),
        },
        headless_worker: {
          baseline: baselineComponents.headless_worker,
          afterWorkload: afterComponents.headless_worker,
          settled: settledComponents.headless_worker,
          delta: computeComponentDelta(baselineComponents.headless_worker, settledComponents.headless_worker),
        },
        frontend: {
          baseline: baselineComponents.frontend,
          afterWorkload: afterComponents.frontend,
          settled: settledComponents.frontend,
          delta: computeComponentDelta(baselineComponents.frontend, settledComponents.frontend),
        },
      },
      notes,
    };
  } finally {
    await harness.dispose();
  }
}

export function runIdleBaseline(overrides?: WorkloadOptions): Promise<ScenarioBaselineResult> {
  const options = resolveWorkloadOptions(overrides);
  return runScenario('idle', options, async (harness, latencies) => {
    const started = performance.now();
    await sleep(options.idleDurationMs);
    latencies.push(performance.now() - started);
    const health = await fetch(`${harness.presentation.url}/api/health`);
    harness.components.presentation.httpRequests += 1;
    harness.components.frontend.httpRequests += 1;
    return {
      operations: 1,
      errors: health.status === 200 ? 0 : 1,
      notes: [`Held loopback presentation and mock headless idle for ${options.idleDurationMs}ms.`],
    };
  });
}

export function runActiveBrowsingBaseline(overrides?: WorkloadOptions): Promise<ScenarioBaselineResult> {
  const options = resolveWorkloadOptions(overrides);
  return runScenario('active_browsing', options, async (harness, latencies) => {
    let errors = 0;
    let operations = 0;
    const socket = await harness.openTrackedSocket(options.socketTimeoutMs);
    try {
      for (let i = 0; i < options.activeIterations; i += 1) {
        const opStart = performance.now();
        const response = await fetch(`${harness.presentation.url}/api/browse/frame`);
        harness.components.presentation.httpRequests += 1;
        harness.components.frontend.httpRequests += 1;
        if (response.status !== 200) errors += 1;
        await response.text();
        harness.components.frontend.syntheticFrameBytes += SYNTHETIC_FRAME_BYTES.byteLength;
        await sendAndWaitEcho(socket, JSON.stringify({ kind: 'frame_tick', seq: i }), options.socketTimeoutMs);
        harness.components.frontend.wsMessages += 1;
        harness.components.presentation.wsMessages += 1;
        latencies.push(performance.now() - opStart);
        operations += 1;
      }
    } finally {
      await harness.closeTrackedSocket(socket, options.socketTimeoutMs);
    }
    return {
      operations,
      errors,
      notes: [
        `Polled synthetic /api/browse/frame and echoed WS ticks across ${options.activeIterations} iterations (no real Chromium browser).`,
      ],
    };
  });
}

export function runConcurrentSessionsBaseline(overrides?: WorkloadOptions): Promise<ScenarioBaselineResult> {
  const options = resolveWorkloadOptions(overrides);
  return runScenario('concurrent_sessions', options, async (harness, latencies) => {
    let errors = 0;
    let operations = 0;
    const sockets: WebSocket[] = [];
    try {
      for (let i = 0; i < options.concurrentSessions; i += 1) {
        sockets.push(await harness.openTrackedSocket(options.socketTimeoutMs));
      }
      await Promise.all(
        sockets.map(async (socket, sessionIndex) => {
          for (let msg = 0; msg < options.concurrentMessagesPerSession; msg += 1) {
            const elapsed = await sendAndWaitEcho(
              socket,
              JSON.stringify({ sessionIndex, msg }),
              options.socketTimeoutMs,
            );
            latencies.push(elapsed);
            harness.components.frontend.wsMessages += 1;
            harness.components.presentation.wsMessages += 1;
            operations += 1;
          }
          const health = await fetch(`${harness.presentation.url}/api/health`);
          harness.components.presentation.httpRequests += 1;
          harness.components.frontend.httpRequests += 1;
          if (health.status !== 200) errors += 1;
        }),
      );
    } finally {
      await Promise.all(sockets.map((socket) => harness.closeTrackedSocket(socket, options.socketTimeoutMs)));
    }

    return {
      operations,
      errors,
      notes: [
        `Opened ${options.concurrentSessions} concurrent WS sessions with ${options.concurrentMessagesPerSession} echo messages each.`,
      ],
    };
  });
}

export function runReconnectBaseline(overrides?: WorkloadOptions): Promise<ScenarioBaselineResult> {
  const options = resolveWorkloadOptions(overrides);
  return runScenario('reconnect', options, async (harness, latencies) => {
    let errors = 0;
    let operations = 0;
    const errorNotes: string[] = [];
    for (let cycle = 0; cycle < options.reconnectCycles; cycle += 1) {
      const cycleStart = performance.now();
      const socket = await harness.openTrackedSocket(options.socketTimeoutMs);
      try {
        await sendAndWaitEcho(socket, JSON.stringify({ kind: 'ping', cycle }), options.socketTimeoutMs);
        harness.components.frontend.wsMessages += 1;
        harness.components.presentation.wsMessages += 1;
        operations += 1;
      } catch (error) {
        errors += 1;
        const kind = error instanceof Error ? error.name : 'UnknownError';
        errorNotes.push(`Reconnect cycle ${cycle} echo failed (${kind}).`);
      } finally {
        await harness.closeTrackedSocket(socket, options.socketTimeoutMs);
      }
      const health = await fetch(`${harness.presentation.url}/api/health`);
      harness.components.presentation.httpRequests += 1;
      harness.components.frontend.httpRequests += 1;
      if (health.status !== 200) errors += 1;
      latencies.push(performance.now() - cycleStart);
    }

    const { recoveryMs, generation } = await harness.restartUpstream();

    // Verify both HTTP and WS proxy through presentation to the restarted upstream generation.
    const postRestartHealth = await fetch(`${harness.presentation.url}/api/health`);
    harness.components.presentation.httpRequests += 1;
    harness.components.frontend.httpRequests += 1;
    const body = (await postRestartHealth.json()) as { ok?: boolean; generation?: number };
    if (postRestartHealth.status !== 200 || body.ok !== true || body.generation !== generation) {
      errors += 1;
      errorNotes.push(
        `Post-restart HTTP health check failed (status=${postRestartHealth.status}, generation=${String(body.generation)}).`,
      );
    }

    const postRestartSocket = await harness.openTrackedSocket(options.socketTimeoutMs);
    try {
      await sendAndWaitEcho(
        postRestartSocket,
        JSON.stringify({ kind: 'post_restart_probe', generation }),
        options.socketTimeoutMs,
      );
      harness.components.frontend.wsMessages += 1;
      harness.components.presentation.wsMessages += 1;
      operations += 1;
    } catch (error) {
      errors += 1;
      const kind = error instanceof Error ? error.name : 'UnknownError';
      errorNotes.push(`Post-restart WS echo failed (${kind}).`);
    } finally {
      await harness.closeTrackedSocket(postRestartSocket, options.socketTimeoutMs);
    }

    return {
      operations,
      errors,
      notes: [
        `Ran ${options.reconnectCycles} frontend reconnect cycles plus 1 upstream recycle rebound on the same loopback port (generation -> ${generation}, ${recoveryMs.toFixed(2)}ms); verified HTTP and WS via presentation after restart.`,
        ...errorNotes,
      ],
    };
  });
}

export function runWorkspaceChurnBaseline(overrides?: WorkloadOptions): Promise<ScenarioBaselineResult> {
  const options = resolveWorkloadOptions(overrides);
  return runScenario('workspace_churn', options, async (harness, latencies) => {
    let operations = 0;
    const errors = 0;
    const workspacesRoot = path.join(harness.rootDir, 'workspaces');
    await fs.mkdir(workspacesRoot, { recursive: true });
    for (let i = 0; i < options.workspaceCycles; i += 1) {
      const cycleStart = performance.now();
      const dir = path.join(workspacesRoot, `ws-${i}`);
      const payload = Buffer.alloc(4096, i & 0xff);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'state.bin'), payload);
      const stat = await fs.stat(path.join(dir, 'state.bin'));
      harness.components.headless_worker.tempBytes += stat.size;
      await fs.rm(dir, { recursive: true, force: true });
      harness.components.headless_worker.tempBytes = Math.max(
        0,
        harness.components.headless_worker.tempBytes - stat.size,
      );
      latencies.push(performance.now() - cycleStart);
      operations += 1;
    }
    return {
      operations,
      errors,
      notes: [
        `Created, wrote and stat-measured 4 KiB fixture state, and removed ${options.workspaceCycles} disposable directories (no real fs.watch watcher).`,
      ],
    };
  });
}

export async function runAllWorkloadBaselines(overrides?: WorkloadOptions): Promise<WorkloadBaselineReport> {
  const options = resolveWorkloadOptions(overrides);
  const scenarios: ScenarioBaselineResult[] = [
    await runIdleBaseline(options),
    await runActiveBrowsingBaseline(options),
    await runConcurrentSessionsBaseline(options),
    await runReconnectBaseline(options),
    await runWorkspaceChurnBaseline(options),
  ];
  const isSoak = Number.parseInt(process.env.PO_WEB_SOAK_DURATION_MS ?? '', 10) >= 60_000;
  return {
    schemaVersion: 2,
    attributionModel: 'shared_process_once_per_phase',
    capturedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    mode: isSoak ? 'soak' : 'fast',
    limitations: [
      'All fixture components run inside one Node process; RSS, heap, GC, and event-loop metrics are sampled once per phase for that shared process and are not attributed to individual logical components.',
      'No real Chromium browser, Playwright context, or fs.watch watcher is instantiated in this Phase 0 loopback fixture.',
    ],
    scenarios,
  };
}
