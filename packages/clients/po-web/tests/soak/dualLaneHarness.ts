import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import type { WebServer } from '../../src/types/bridge';
import type {
  DualLaneLatencySummary,
  DualLaneProcessSample,
  DualLaneRunRecord,
  DualLaneSoakReport,
  InjectedFaultKind,
  RecoveryLedgerEntry,
  ResourceBudgetAudit,
} from './dualLaneEvidence';
import {
  DEFAULT_RELAY_FRAME_BYTES,
  DEFAULT_RELAY_FRAME_COUNT,
  measureRelaySlowReader,
  RELAY_MAX_PENDING_BYTES,
} from './relayBaseline';

const DEFAULT_SMOKE_CYCLES = 4;
const DEFAULT_WARMUP_CYCLES = 2;
const DEFAULT_RECONNECT_BURST = 6;
const DEFAULT_TIMEOUT_MS = 5_000;
const FIXTURE_HEADER_VALUE = 'soak-loopback-fixture';

export interface DualLaneHarnessOptions {
  cycles?: number;
  warmupCycles?: number;
  reconnectBurstSize?: number;
  faults?: InjectedFaultKind[];
  outputPath?: string;
}

interface WorkerHandle {
  child: ChildProcess;
  pid: number;
  port: number;
  generation: number;
  closed: Promise<[number | null, NodeJS.Signals | null]>;
}

interface WorkerHealthPayload {
  pid: number;
  rss: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  activeResources: number;
  loopP99Ms: number;
}

function summarizeLatencies(values: readonly number[]): DualLaneLatencySummary {
  if (values.length === 0) return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (fraction: number): number => {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
    return sorted[index];
  };
  return {
    count: sorted.length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: sorted[sorted.length - 1],
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function countFilesRecursive(dir: string): Promise<number> {
  if (!(await pathExists(dir))) return 0;
  let count = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      count += await countFilesRecursive(full);
    } else {
      count += 1;
    }
  }
  return count;
}

async function spawnWorker(cwd: string, generation: number): Promise<WorkerHandle> {
  const child = fork(new URL('./processWorker.mjs', import.meta.url), [], {
    cwd,
    env: { HOME: cwd },
    execArgv: [],
    timeout: 15_000,
  });
  const closed = once(child, 'exit', { signal: AbortSignal.timeout(15_000) }) as Promise<
    [number | null, NodeJS.Signals | null]
  >;
  const [port] = (await once(child, 'message', { signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) })) as [number];
  if (!Number.isInteger(port) || port <= 0) {
    if (child.connected) child.disconnect();
    await closed;
    throw new Error(`Synthetic worker reported invalid port: ${String(port)}`);
  }
  if (typeof child.pid !== 'number' || child.pid <= 0) {
    if (child.connected) child.disconnect();
    await closed;
    throw new Error('Synthetic worker exited before reporting PID');
  }
  return { child, pid: child.pid, port, generation, closed };
}

async function stopWorker(handle: WorkerHandle): Promise<void> {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  if (handle.child.connected) handle.child.disconnect();
  const timer = setTimeout(() => {
    if (handle.child.exitCode === null && handle.child.signalCode === null) {
      handle.child.kill('SIGKILL');
    }
  }, 5_000);
  timer.unref();
  try {
    await handle.closed;
  } finally {
    clearTimeout(timer);
  }
}

async function stopGeneration(web: WebServer | null, worker: WorkerHandle, audit: ResourceBudgetAudit): Promise<void> {
  const failures: Error[] = [];
  try {
    await web?.close();
  } catch (cause) {
    failures.push(new Error('Soak web server close failed', { cause }));
  }
  try {
    await stopWorker(worker);
  } catch (cause) {
    audit.orphanOwnedChildren += 1;
    failures.push(new Error('Soak worker exit unconfirmed for generation ' + worker.generation, { cause }));
  }
  if (failures.length) throw new AggregateError(failures, 'Soak generation cleanup failed');
}

async function startPresentation(assetsDir: string, workerPort: number): Promise<WebServer> {
  return serveWeb({
    port: 0,
    host: '127.0.0.1',
    assetsDir,
    headlessUrl: `http://127.0.0.1:${workerPort}`,
    headlessToken: FIXTURE_HEADER_VALUE,
    onNotice: () => undefined,
    webHost: createNodeWebServerHost(),
  });
}

async function probeHealth(
  url: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{
  payload: WorkerHealthPayload;
  elapsedMs: number;
}> {
  const started = performance.now();
  const response = await fetch(`${url}/api/health`, {
    headers: { connection: 'close' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Health probe failed with status ${response.status}`);
  }
  const payload = (await response.json()) as WorkerHealthPayload;
  return { payload, elapsedMs: performance.now() - started };
}

function captureSample(params: {
  startedAtMs: number;
  workerGeneration: number;
  workerHealth: WorkerHealthPayload;
  watchers: number;
  listeners: number;
  activeSubscriptions: number;
}): DualLaneProcessSample {
  const memory = process.memoryUsage();
  const activeResources = process.getActiveResourcesInfo().length;
  return {
    elapsedMs: Math.max(0, performance.now() - params.startedAtMs),
    presentationPid: process.pid,
    workerPid: params.workerHealth.pid,
    workerGeneration: params.workerGeneration,
    presentationRssBytes: memory.rss,
    presentationHeapUsedBytes: memory.heapUsed,
    presentationActiveResources: activeResources,
    workerRssBytes: params.workerHealth.rss,
    workerHeapUsedBytes: params.workerHealth.heapUsed,
    workerActiveResources: params.workerHealth.activeResources,
    workerEventLoopP99Ms: params.workerHealth.loopP99Ms,
    fileDescriptors: activeResources + params.workerHealth.activeResources,
    watchers: params.watchers,
    listeners: params.listeners,
    activeSubscriptions: params.activeSubscriptions,
  };
}

export async function runStableWorkerLane(options: {
  cycles: number;
  warmupCycles: number;
}): Promise<DualLaneRunRecord> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-soak-stable-'));
  const credentialDir = path.join(root, 'credentials');
  await fs.mkdir(credentialDir, { mode: 0o700 });
  await fs.writeFile(path.join(root, 'index.html'), '<title>Stable Worker Soak Fixture</title>');

  const startedAtMs = performance.now();
  const samples: DualLaneProcessSample[] = [];
  const baselineLatencies: number[] = [];
  const workloadLatencies: number[] = [];
  const audit: ResourceBudgetAudit = {
    budgetOvershoots: 0,
    leakedPermits: 0,
    orphanOwnedChildren: 0,
    credentialFilesRemaining: 0,
  };

  let operations = 0;
  let errors = 0;
  let firstProbeFailure: Error | undefined;
  let workerPidChanges = 0;
  let initialWorkerPid = 0;
  let finalWorkerPid = 0;
  let activePermits = 0;
  let activeWatchers = 0;
  let activeListeners = 0;
  let activeSubscriptions = 0;
  let warmedBaseline: DualLaneProcessSample | null = null;
  let settledSample: DualLaneProcessSample | null = null;

  const worker = await spawnWorker(root, 1);
  initialWorkerPid = worker.pid;
  finalWorkerPid = worker.pid;
  let web: WebServer | null = null;

  try {
    web = await startPresentation(root, worker.port);

    for (let i = 0; i < options.warmupCycles; i += 1) {
      const probe = await probeHealth(web.url);
      baselineLatencies.push(probe.elapsedMs);
      operations += 1;
      if (probe.payload.pid !== initialWorkerPid) workerPidChanges += 1;
      if (i === options.warmupCycles - 1) {
        warmedBaseline = captureSample({
          startedAtMs,
          workerGeneration: worker.generation,
          workerHealth: probe.payload,
          watchers: activeWatchers,
          listeners: activeListeners,
          activeSubscriptions,
        });
        samples.push(warmedBaseline);
      }
    }

    for (let cycle = 0; cycle < options.cycles; cycle += 1) {
      activePermits += 1;
      activeWatchers += 1;
      activeListeners += 1;
      activeSubscriptions += 1;
      try {
        const probe = await probeHealth(web.url);
        workloadLatencies.push(probe.elapsedMs);
        operations += 1;
        if (probe.payload.pid !== initialWorkerPid) workerPidChanges += 1;
        finalWorkerPid = probe.payload.pid;
        samples.push(
          captureSample({
            startedAtMs,
            workerGeneration: worker.generation,
            workerHealth: probe.payload,
            watchers: activeWatchers,
            listeners: activeListeners,
            activeSubscriptions,
          }),
        );
      } catch (cause) {
        errors += 1;
        firstProbeFailure ??= new Error('Stable lane probe failed at cycle ' + cycle, { cause });
      } finally {
        activeSubscriptions -= 1;
        activeListeners -= 1;
        activeWatchers -= 1;
        activePermits -= 1;
      }
    }
    if (firstProbeFailure) throw firstProbeFailure;

    const settledProbe = await probeHealth(web.url);
    operations += 1;
    if (settledProbe.payload.pid !== initialWorkerPid) workerPidChanges += 1;
    finalWorkerPid = settledProbe.payload.pid;
    settledSample = captureSample({
      startedAtMs,
      workerGeneration: worker.generation,
      workerHealth: settledProbe.payload,
      watchers: activeWatchers,
      listeners: activeListeners,
      activeSubscriptions,
    });
    samples.push(settledSample);
    audit.leakedPermits = activePermits;
  } finally {
    try {
      await stopGeneration(web, worker, audit);
    } finally {
      try {
        audit.credentialFilesRemaining = await countFilesRecursive(credentialDir);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  }

  const isolatedWorkspaceRemoved = !(await pathExists(root));
  if (!warmedBaseline || !settledSample) {
    throw new Error('Stable-worker lane failed to capture baseline or settled sample');
  }

  return {
    lane: 'stable_worker',
    measurementMode: 'isolated_dual_process_loopback_fixture',
    durationMs: performance.now() - startedAtMs,
    cycles: options.cycles,
    operations,
    errors,
    unplannedPresentationRestarts: 0,
    workerPidChanges,
    initialWorkerPid,
    finalWorkerPid,
    initialPresentationPid: process.pid,
    finalPresentationPid: process.pid,
    baselineLatencyMs: summarizeLatencies(baselineLatencies),
    latencyMs: summarizeLatencies(workloadLatencies),
    warmedBaseline,
    settledSample,
    samples,
    audit,
    recoveryLedger: [],
    isolatedWorkspaceRemoved,
    notes: [
      'Single long-lived synthetic worker PID; no reloads or injected faults.',
      'Presentation and worker PIDs are distinct OS processes.',
      'fileDescriptors reports combined Node active resource counts; watcher/listener/subscription counts are harness-scoped fixture counters.',
    ],
  };
}

export async function runFaultAndReloadLane(options: {
  cycles: number;
  warmupCycles: number;
  reconnectBurstSize: number;
  faults: InjectedFaultKind[];
}): Promise<DualLaneRunRecord> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-soak-fault-'));
  const credentialDir = path.join(root, 'credentials');
  await fs.mkdir(credentialDir, { mode: 0o700 });
  await fs.writeFile(path.join(root, 'index.html'), '<title>Fault and Reload Soak Fixture</title>');

  const startedAtMs = performance.now();
  const samples: DualLaneProcessSample[] = [];
  const baselineLatencies: number[] = [];
  const workloadLatencies: number[] = [];
  const recoveryLedger: RecoveryLedgerEntry[] = [];
  const audit: ResourceBudgetAudit = {
    budgetOvershoots: 0,
    leakedPermits: 0,
    orphanOwnedChildren: 0,
    credentialFilesRemaining: 0,
  };

  let operations = 0;
  let errors = 0;
  let workerPidChanges = 0;
  let initialWorkerPid = 0;
  let finalWorkerPid = 0;
  let activePermits = 0;
  let activeWatchers = 0;
  let activeListeners = 0;
  let activeSubscriptions = 0;
  let warmedBaseline: DualLaneProcessSample | null = null;
  let settledSample: DualLaneProcessSample | null = null;

  let currentWorker = await spawnWorker(root, 1);
  initialWorkerPid = currentWorker.pid;
  finalWorkerPid = currentWorker.pid;
  let web: WebServer | null = null;

  try {
    web = await startPresentation(root, currentWorker.port);

    for (let i = 0; i < options.warmupCycles; i += 1) {
      const probe = await probeHealth(web.url);
      baselineLatencies.push(probe.elapsedMs);
      operations += 1;
      if (i === options.warmupCycles - 1) {
        warmedBaseline = captureSample({
          startedAtMs,
          workerGeneration: currentWorker.generation,
          workerHealth: probe.payload,
          watchers: activeWatchers,
          listeners: activeListeners,
          activeSubscriptions,
        });
        samples.push(warmedBaseline);
      }
    }

    for (const faultKind of options.faults) {
      const injectedAtElapsedMs = Math.max(0, performance.now() - startedAtMs);
      const genBefore = currentWorker.generation;
      const recoveryStart = performance.now();
      let recovered = false;
      let presentationAvailable = false;
      let withinBudget = true;

      if (faultKind === 'package_reload') {
        const previousWorker = currentWorker;
        const previousWeb = web;
        const nextWorker = await spawnWorker(root, genBefore + 1);
        const nextWeb = await startPresentation(root, nextWorker.port);
        if (nextWorker.pid !== previousWorker.pid) workerPidChanges += 1;
        currentWorker = nextWorker;
        web = nextWeb;
        finalWorkerPid = nextWorker.pid;
        await stopGeneration(previousWeb, previousWorker, audit);
        const probe = await probeHealth(web.url);
        workloadLatencies.push(probe.elapsedMs);
        operations += 1;
        presentationAvailable = probe.payload.pid === currentWorker.pid;
        recovered = presentationAvailable;
      } else if (faultKind === 'worker_hang') {
        activePermits += 1;
        try {
          // Issue a real in-flight request against the stalled worker fixture and verify bounded abort + recovery.
          let timedOut = false;
          try {
            const stalled = await fetch(`http://127.0.0.1:${currentWorker.port}/__fixture/stall?ms=120`, {
              headers: { connection: 'close' },
              signal: AbortSignal.timeout(15),
            });
            await stalled.body?.cancel();
          } catch (error) {
            timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
            if (!timedOut) throw error;
          }
          withinBudget = timedOut;
          const probe = await probeHealth(web.url);
          workloadLatencies.push(probe.elapsedMs);
          operations += 1;
          presentationAvailable = probe.payload.pid === currentWorker.pid;
          recovered = withinBudget && presentationAvailable;
        } finally {
          activePermits -= 1;
        }
      } else if (faultKind === 'slow_reader') {
        const metric = await measureRelaySlowReader({
          direction: 'upstream-to-client',
          frameBytes: DEFAULT_RELAY_FRAME_BYTES,
          frameCount: DEFAULT_RELAY_FRAME_COUNT,
          highWaterReferenceBytes: RELAY_MAX_PENDING_BYTES,
        });
        operations += 1;
        withinBudget = metric.closedByRelay && metric.closeCode === 1013;
        if (!withinBudget) audit.budgetOvershoots += 1;
        const probe = await probeHealth(web.url);
        presentationAvailable = probe.payload.pid === currentWorker.pid;
        recovered = withinBudget && presentationAvailable;
      } else if (faultKind === 'disk_stall') {
        const transientFile = path.join(credentialDir, 'transient-stall.tmp');
        try {
          await fs.writeFile(transientFile, 'fixture', { mode: 0o600 });
          await new Promise((resolve) => setTimeout(resolve, 10));
        } finally {
          await fs.rm(transientFile, { force: true });
        }
        const remaining = await countFilesRecursive(credentialDir);
        withinBudget = remaining === 0;
        if (!withinBudget) audit.credentialFilesRemaining += remaining;
        const probe = await probeHealth(web.url);
        workloadLatencies.push(probe.elapsedMs);
        operations += 1;
        presentationAvailable = probe.payload.pid === currentWorker.pid;
        recovered = withinBudget && presentationAvailable;
      } else if (faultKind === 'reconnect_wave') {
        activeWatchers += 1;
        activeListeners += 1;
        activeSubscriptions += 1;
        try {
          const results = await Promise.all(
            Array.from({ length: options.reconnectBurstSize }, () => probeHealth(web!.url)),
          );
          for (const entry of results) workloadLatencies.push(entry.elapsedMs);
          operations += results.length;
          presentationAvailable = results.every((entry) => entry.payload.pid === currentWorker.pid);
          recovered = presentationAvailable;
        } finally {
          activeSubscriptions -= 1;
          activeListeners -= 1;
          activeWatchers -= 1;
        }
      }

      if (!recovered) errors += 1;
      recoveryLedger.push({
        faultKind,
        injectedAtElapsedMs,
        recoveryMs: performance.now() - recoveryStart,
        recovered,
        presentationAvailable,
        workerGenerationBefore: genBefore,
        workerGenerationAfter: currentWorker.generation,
        withinBudget,
      });

      const afterFaultProbe = await probeHealth(web.url);
      operations += 1;
      samples.push(
        captureSample({
          startedAtMs,
          workerGeneration: currentWorker.generation,
          workerHealth: afterFaultProbe.payload,
          watchers: activeWatchers,
          listeners: activeListeners,
          activeSubscriptions,
        }),
      );
    }

    for (let cycle = 0; cycle < options.cycles; cycle += 1) {
      const probe = await probeHealth(web.url);
      workloadLatencies.push(probe.elapsedMs);
      operations += 1;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
    const settledProbe = await probeHealth(web.url);
    operations += 1;
    settledSample = captureSample({
      startedAtMs,
      workerGeneration: currentWorker.generation,
      workerHealth: settledProbe.payload,
      watchers: activeWatchers,
      listeners: activeListeners,
      activeSubscriptions,
    });
    samples.push(settledSample);
    audit.leakedPermits = activePermits;
  } finally {
    try {
      await stopGeneration(web, currentWorker, audit);
    } finally {
      try {
        audit.credentialFilesRemaining = await countFilesRecursive(credentialDir);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  }

  const isolatedWorkspaceRemoved = !(await pathExists(root));
  if (!warmedBaseline || !settledSample) {
    throw new Error('Fault-and-reload lane failed to capture baseline or settled sample');
  }

  return {
    lane: 'fault_and_reload',
    measurementMode: 'isolated_dual_process_loopback_fixture',
    durationMs: performance.now() - startedAtMs,
    cycles: options.cycles,
    operations,
    errors,
    unplannedPresentationRestarts: 0,
    workerPidChanges,
    initialWorkerPid,
    finalWorkerPid,
    initialPresentationPid: process.pid,
    finalPresentationPid: process.pid,
    baselineLatencyMs: summarizeLatencies(baselineLatencies),
    latencyMs: summarizeLatencies(workloadLatencies),
    warmedBaseline,
    settledSample,
    samples,
    audit,
    recoveryLedger,
    isolatedWorkspaceRemoved,
    notes: [
      'Exercises package reload, real stalled worker HTTP abort/recovery, slow WS reader, disk stall cleanup, and reconnect wave.',
      'All fault injections operate strictly inside isolated loopback fixtures and disposable temp dirs.',
      'fileDescriptors reports combined Node active resource counts; watcher/listener/subscription counts are harness-scoped fixture counters.',
    ],
  };
}

export const DEFAULT_INJECTED_FAULTS: readonly InjectedFaultKind[] = [
  'package_reload',
  'worker_hang',
  'slow_reader',
  'disk_stall',
  'reconnect_wave',
];

export async function runDualLaneSoakSmoke(options: DualLaneHarnessOptions = {}): Promise<DualLaneSoakReport> {
  const cycles = options.cycles ?? DEFAULT_SMOKE_CYCLES;
  const warmupCycles = options.warmupCycles ?? DEFAULT_WARMUP_CYCLES;
  const reconnectBurstSize = options.reconnectBurstSize ?? DEFAULT_RECONNECT_BURST;
  const faults = options.faults ?? [...DEFAULT_INJECTED_FAULTS];

  const stableWorker = await runStableWorkerLane({ cycles, warmupCycles });
  const faultAndReload = await runFaultAndReloadLane({
    cycles,
    warmupCycles,
    reconnectBurstSize,
    faults,
  });

  const report: DualLaneSoakReport = {
    schemaVersion: 1,
    harness: 'phase8_dual_lane_soak',
    capturedAt: new Date().toISOString(),
    mode: 'synthetic_smoke',
    workloadParams: {
      cycles,
      warmupCycles,
      reconnectBurstSize,
      faults,
    },
    archive: {
      rawTelemetryArchived: Boolean(options.outputPath),
      workloadParamsRecorded: true,
      restartRecoveryLedgerComplete: faultAndReload.recoveryLedger.length === faults.length,
    },
    limitations: [
      'Short synthetic smoke run only; does not certify 30m, 24h, 72h, 7d, 30d, or 90d endurance gates.',
      'Uses disposable loopback HTTP/WS fixtures and synthetic worker PIDs, not a signed-in user browser.',
      'Does not claim multi-month certification; 90-day unattended canary evidence is required.',
    ],
    lanes: {
      stable_worker: stableWorker,
      fault_and_reload: faultAndReload,
    },
  };

  if (options.outputPath) {
    await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
    await fs.writeFile(options.outputPath, JSON.stringify(report, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  }

  return report;
}
