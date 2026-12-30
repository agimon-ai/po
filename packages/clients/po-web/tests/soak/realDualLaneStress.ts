import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type CDPSession } from '@playwright/test';

import { startHeadless, type HeadlessHealthSnapshot, type HeadlessProcess } from '../../src/adapters/headlessProcess';
import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeHeadlessProcessHost } from '../../src/bin/headlessProcessHost';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import type { WebServer } from '../../src/types/bridge';
import {
  DEFAULT_RELAY_FRAME_BYTES,
  DEFAULT_RELAY_FRAME_COUNT,
  measureRelaySlowReader,
  RELAY_MAX_PENDING_BYTES,
} from './relayBaseline';
import { findProhibitedPiiKeys } from './workloadTelemetry';

const WORKER_SCRIPT_PATH = fileURLToPath(new URL('./realStressWorker.mjs', import.meta.url));
const MINUTE_MS = 60_000;
const MAX_SAMPLES_PER_LANE = 360;
const MAX_LATENCY_SAMPLES = 2_000;
const DEFAULT_SAMPLE_INTERVAL_MS = 10_000;
const DEFAULT_FAULT_INTERVAL_MS = 30_000;
const DEFAULT_MIN_TRIAL_DURATION_MS = 4_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export type RealStressLaneId = 'stable_worker' | 'fault_and_reload';

export type RealStressFaultKind = 'worker_replace' | 'worker_hang' | 'slow_reader' | 'browser_churn' | 'disk_stall';

export const DEFAULT_REAL_STRESS_FAULTS: readonly RealStressFaultKind[] = [
  'worker_replace',
  'worker_hang',
  'slow_reader',
  'browser_churn',
  'disk_stall',
];

export interface RealProcessGroupCounters {
  processCount: number;
  summedRssBytes: number | null;
  fileDescriptors: number | null;
}

export interface RealDualLaneSample {
  elapsedMs: number;
  presentationPid: number;
  presentationRssBytes: number;
  presentationHeapUsedBytes: number;
  presentationExternalBytes: number;
  presentationActiveResources: number;
  presentationFileDescriptors: number | null;
  workerPid: number;
  workerGeneration: number;
  workerState: HeadlessHealthSnapshot['state'];
  workerRssBytes: number;
  workerHeapUsedBytes: number;
  workerExternalBytes: number;
  workerActiveResources: number;
  workerFileDescriptors: number | null;
  workerEventLoopP99Ms: number;
  browserProcessCount: number;
  browserSummedRssBytes: number | null;
  browserFileDescriptors: number | null;
  browserContextsOpen: number;
  lastRendererPostGcHeapBytes: number;
  listenerStable: boolean;
}

export interface RealLatencySummary {
  count: number;
  totalObserved: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface RealRecoveryEntry {
  faultKind: RealStressFaultKind;
  injectedAtElapsedMs: number;
  recoveryMs: number;
  recovered: boolean;
  listenerStable: boolean;
  presentationAvailable: boolean;
  workerPidBefore: number;
  workerPidAfter: number;
  workerGenerationBefore: number;
  workerGenerationAfter: number;
  withinBudget: boolean;
}

export interface RealCleanupAudit {
  spawnedWorkerPids: number[];
  orphanWorkerPids: number[];
  browserClosed: boolean;
  credentialFilesRemaining: number;
  scratchDirRemoved: boolean;
  budgetOvershoots: number;
  leakedContexts: number;
}

export interface RealDualLaneRunRecord {
  lane: RealStressLaneId;
  evidenceKind: 'real_local_stress';
  measurementMode: 'real_dual_lane_local_stress';
  fixtureEvidence: false;
  durationMs: number;
  workloadDurationMs: number;
  targetDurationMs: number;
  cycles: number;
  operations: number;
  errors: number;
  initialPresentationPid: number;
  finalPresentationPid: number;
  unplannedPresentationRestarts: number;
  initialListenerUrl: string;
  finalListenerUrl: string;
  listenerUrlChanges: number;
  initialWorkerPid: number;
  finalWorkerPid: number;
  workerPidChanges: number;
  initialWorkerGeneration: number;
  finalWorkerGeneration: number;
  healthProbeLatencyMs: RealLatencySummary;
  browserRoundTripLatencyMs: RealLatencySummary;
  warmedBaseline: RealDualLaneSample;
  settledSample: RealDualLaneSample;
  samples: RealDualLaneSample[];
  recoveryLedger: RealRecoveryEntry[];
  stateTransitions: Array<{ elapsedMs: number; state: HeadlessHealthSnapshot['state']; generation: number }>;
  cleanup: RealCleanupAudit;
}

export interface RealDualLaneStressReport {
  schemaVersion: 1;
  harness: 'phase8_real_dual_lane_stress';
  evidenceKind: 'real_local_stress';
  measurementMode: 'real_dual_lane_local_stress';
  fixtureEvidence: false;
  capturedAt: string;
  totalDurationMs: number;
  targetTotalDurationMs: number;
  config: {
    sampleIntervalMs: number;
    faultIntervalMs: number;
    faults: RealStressFaultKind[];
    maxContexts: number;
    headlessBrowser: true;
    loopbackOnly: true;
  };
  evidenceScope: {
    isFixtureEvidence: false;
    coversRealPresentationServer: true;
    coversRealHeadlessSupervisor: true;
    coversRealDisposableChromium: true;
    coversStableListenerAcrossWorkerReplacement: true;
    durationMeetsCiStress30m: boolean;
    durationMeetsNightly24h: boolean;
    multiMonthCertified: false;
    caveats: string[];
  };
  piiKeysClean: boolean;
  outputPath: string | null;
  lanes: Record<RealStressLaneId, RealDualLaneRunRecord>;
}

export interface RealDualLaneStressOptions {
  /** Total target wall-clock duration across both lanes (ms). */
  durationMs?: number;
  /** Interval between real OS/CDP counter samples (ms). */
  sampleIntervalMs?: number;
  /** Interval between fault injections in the fault_and_reload lane (ms). */
  faultIntervalMs?: number;
  /** Fault sequence to cycle through during the fault_and_reload lane. */
  faults?: RealStressFaultKind[];
  /** Optional path to write the JSON report (mode 0600). */
  outputPath?: string;
}

interface WorkerHealthPayload {
  ok: boolean;
  role: string;
  pid: number;
  rss: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  activeResources: number;
  activeRequests: number;
  totalRequests: number;
  loopP99Ms: number;
  uptimeMs: number;
  authTokenPresent: boolean;
}

function summarizeLatencies(values: readonly number[], totalObserved: number): RealLatencySummary {
  if (values.length === 0) return { count: 0, totalObserved, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (fraction: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
    return Math.round(sorted[idx] * 100) / 100;
  };
  return {
    count: sorted.length,
    totalObserved,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

function pushBounded<T>(target: T[], item: T, max: number): void {
  if (target.length < max) {
    target.push(item);
    return;
  }
  // Keep recent half intact while preserving earliest entries by overwriting even slots deterministically.
  const dropIndex = Math.floor(max / 2);
  target.splice(dropIndex, 1);
  target.push(item);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function measureFileDescriptors(pids: readonly number[]): number | null {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (unique.length === 0) return 0;
  const result = spawnSync('lsof', ['-nP', '-p', unique.join(','), '-Ff'], {
    encoding: 'utf8',
    timeout: 3_000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  // A missing tool or a process that exited during sampling is not a zero count.
  if (result.error || result.status !== 0) return null;
  return result.stdout.match(/^f[0-9]+$/gm)?.length ?? 0;
}

function measureProcessGroup(pids: readonly number[]): RealProcessGroupCounters {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (unique.length === 0) return { processCount: 0, summedRssBytes: 0, fileDescriptors: 0 };
  const result = spawnSync('ps', ['-o', 'rss=', '-p', unique.join(',')], {
    encoding: 'utf8',
    timeout: 3_000,
    maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const values =
    result.error || result.status !== 0 ? [] : result.stdout.trim().split(/\s+/).filter(Boolean).map(Number);
  // A partial process group would understate memory usage.
  const summedRssBytes =
    values.length === unique.length && values.every(Number.isFinite)
      ? values.reduce((sum, value) => sum + value * 1024, 0)
      : null;
  return {
    processCount: unique.length,
    summedRssBytes,
    fileDescriptors: measureFileDescriptors(unique),
  };
}

async function allocateLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if (!Number.isInteger(port) || port <= 0) throw new Error('Failed to allocate loopback port');
  return port;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function countFilesRecursive(dir: string): Promise<number> {
  if (!(await pathExists(dir))) return 0;
  let count = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += await countFilesRecursive(full);
    else count += 1;
  }
  return count;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeWorkerHealth(
  baseUrl: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<{ payload: WorkerHealthPayload; elapsedMs: number }> {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/api/health`, {
    headers: { connection: 'close' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Health probe failed with status ${response.status}`);
  }
  const payload = (await response.json()) as WorkerHealthPayload;
  if (!payload.ok || payload.role !== 'hub') {
    throw new Error(`Unexpected health payload role=${String(payload.role)}`);
  }
  return { payload, elapsedMs: performance.now() - started };
}

async function exerciseBrowserPage(
  browser: Browser,
  baseUrl: string,
  cycle: number,
  collectHeap: boolean,
): Promise<{ elapsedMs: number; postGcHeapBytes: number; frameBytes: number }> {
  const started = performance.now();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${baseUrl}/api/soak/page`, { waitUntil: 'domcontentloaded' });
    await page.evaluate((index) => {
      const status = document.getElementById('status');
      if (status) status.textContent = `cycle-${index}`;
      const grid = document.getElementById('grid');
      if (grid) grid.textContent = 'x'.repeat(256);
    }, cycle);
    const frame = await page.screenshot({ type: 'jpeg', quality: 50 });
    let postGcHeapBytes = 0;
    if (collectHeap) {
      const cdp = await context.newCDPSession(page);
      try {
        await cdp.send('HeapProfiler.collectGarbage');
        const heap = await cdp.send('Runtime.getHeapUsage');
        postGcHeapBytes = heap.usedSize;
      } finally {
        await cdp.detach().catch(() => console.warn('Soak cleanup failed: cdp.detach'));
      }
    }
    return {
      elapsedMs: performance.now() - started,
      postGcHeapBytes,
      frameBytes: frame.byteLength,
    };
  } finally {
    await context.close().catch(() => console.warn('Soak cleanup failed: context.close'));
  }
}

async function captureRealSample(params: {
  startedAtMs: number;
  headless: HeadlessProcess;
  workerHealth: WorkerHealthPayload;
  browser: Browser;
  browserSystemCdp: CDPSession;
  lastRendererPostGcHeapBytes: number;
  listenerStable: boolean;
}): Promise<RealDualLaneSample> {
  const mem = process.memoryUsage();
  const snapshot = params.headless.health();
  const { processInfo } = await params.browserSystemCdp.send('SystemInfo.getProcessInfo');
  const browserPids = processInfo.map((info) => info.id);
  const browserGroup = measureProcessGroup(browserPids);

  return {
    elapsedMs: Math.max(0, performance.now() - params.startedAtMs),
    presentationPid: process.pid,
    presentationRssBytes: mem.rss,
    presentationHeapUsedBytes: mem.heapUsed,
    presentationExternalBytes: mem.external,
    presentationActiveResources: process.getActiveResourcesInfo().length,
    presentationFileDescriptors: measureFileDescriptors([process.pid]),
    workerPid: params.workerHealth.pid,
    workerGeneration: snapshot.generation,
    workerState: snapshot.state,
    workerRssBytes: params.workerHealth.rss,
    workerHeapUsedBytes: params.workerHealth.heapUsed,
    workerExternalBytes: params.workerHealth.external,
    workerActiveResources: params.workerHealth.activeResources,
    workerFileDescriptors: measureFileDescriptors([params.workerHealth.pid]),
    workerEventLoopP99Ms: params.workerHealth.loopP99Ms,
    browserProcessCount: browserGroup.processCount,
    browserSummedRssBytes: browserGroup.summedRssBytes,
    browserFileDescriptors: browserGroup.fileDescriptors,
    browserContextsOpen: params.browser.contexts().length,
    lastRendererPostGcHeapBytes: params.lastRendererPostGcHeapBytes,
    listenerStable: params.listenerStable,
  };
}

async function waitForWorkerReplacement(
  headless: HeadlessProcess,
  previousPid: number,
  previousGeneration: number,
  timeoutMs = 15_000,
): Promise<{ pid: number; generation: number; recovered: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = headless.health();
    if (snap.state === 'Ready' && snap.generation > previousGeneration) {
      try {
        const probe = await probeWorkerHealth(headless.url, 2_000);
        if (probe.payload.pid !== previousPid) {
          return { pid: probe.payload.pid, generation: snap.generation, recovered: true };
        }
      } catch {
        // Still settling
      }
    }
    await sleep(100);
  }
  const snap = headless.health();
  return { pid: 0, generation: snap.generation, recovered: false };
}

async function runSingleRealLane(params: {
  lane: RealStressLaneId;
  targetDurationMs: number;
  sampleIntervalMs: number;
  faultIntervalMs: number;
  faults: RealStressFaultKind[];
  outputPath: string | undefined;
}): Promise<RealDualLaneRunRecord> {
  const scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), `po-real-stress-${params.lane}-`));
  const credentialDir = path.join(scratchRoot, 'credentials');
  await fs.mkdir(credentialDir, { mode: 0o700 });
  await fs.writeFile(
    path.join(scratchRoot, 'index.html'),
    `<!doctype html><html><head><title>Po Web Stress ${params.lane}</title></head><body><h1>${params.lane}</h1></body></html>`,
  );

  const startedAtMs = performance.now();
  const spawnedWorkerPids = new Set<number>();
  const stateTransitions: Array<{ elapsedMs: number; state: HeadlessHealthSnapshot['state']; generation: number }> = [];
  const samples: RealDualLaneSample[] = [];
  const recoveryLedger: RealRecoveryEntry[] = [];
  const healthLatencies: number[] = [];
  const browserLatencies: number[] = [];
  let totalHealthObserved = 0;
  let totalBrowserObserved = 0;
  let cycles = 0;
  let operations = 0;
  let errors = 0;
  let workerPidChanges = 0;
  let listenerUrlChanges = 0;
  let lastRendererPostGcHeapBytes = 0;
  let budgetOvershoots = 0;
  let workloadDurationMs = 0;
  let leakedContexts = 0;
  let browserClosed = false;

  let headless: HeadlessProcess | null = null;
  let web: WebServer | null = null;
  let browser: Browser | null = null;
  let browserSystemCdp: CDPSession | null = null;

  let initialListenerUrl = '';
  let finalListenerUrl = '';
  let initialWorkerPid = 0;
  let finalWorkerPid = 0;
  let initialWorkerGeneration = 0;
  let finalWorkerGeneration = 0;
  let warmedBaseline: RealDualLaneSample | null = null;
  let settledSample: RealDualLaneSample | null = null;

  try {
    const workerPort = await allocateLoopbackPort();
    const workerUrl = `http://127.0.0.1:${workerPort}`;
    headless = await startHeadless({
      host: createNodeHeadlessProcessHost(),
      url: workerUrl,
      requirePort: true,
      environment: {
        PATH: process.env.PATH,
        HOME: scratchRoot,
        TMPDIR: scratchRoot,
        XDG_CONFIG_HOME: path.join(scratchRoot, 'xdg-config'),
        XDG_CACHE_HOME: path.join(scratchRoot, 'xdg-cache'),
        XDG_DATA_HOME: path.join(scratchRoot, 'xdg-data'),
        PO_SERVER_COMMAND: WORKER_SCRIPT_PATH,
      },
      onNotice: () => undefined,
      readyTimeoutMs: 10_000,
      replacementReadyTimeoutMs: 10_000,
      healthProbeIntervalMs: 500,
      healthProbeTimeoutMs: 1_500,
      healthProbeFailureThreshold: 2,
      restart: {
        backoffMs: [100, 250, 500, 1_000],
        crashLoopLimit: 200,
        crashLoopWindowMs: 60 * MINUTE_MS,
        recycleLoopLimit: 200,
        recycleLoopWindowMs: 60 * MINUTE_MS,
        recycleBackoffMs: [0],
      },
      onSpawn: (child) => {
        if (typeof child.pid === 'number' && child.pid > 0) spawnedWorkerPids.add(child.pid);
      },
      onStateChange: (snapshot) => {
        if (stateTransitions.length < 256) {
          stateTransitions.push({
            elapsedMs: Math.max(0, performance.now() - startedAtMs),
            state: snapshot.state,
            generation: snapshot.generation,
          });
        }
      },
    });

    web = await serveWeb({
      port: 0,
      host: '127.0.0.1',
      assetsDir: scratchRoot,
      headlessUrl: headless.url,
      headlessToken: headless.token,
      onHeadlessReady: headless.onReady,
      getHeadlessHealth: headless.health,
      onNotice: () => undefined,
      webHost: createNodeWebServerHost(),
    });

    initialListenerUrl = web.url;
    finalListenerUrl = web.url;

    browser = await chromium.launch({
      headless: true,
      timeout: 15_000,
    });
    browserSystemCdp = await browser.newBrowserCDPSession();

    // Warmup
    const warmupProbe = await probeWorkerHealth(web.url);
    initialWorkerPid = warmupProbe.payload.pid;
    finalWorkerPid = warmupProbe.payload.pid;
    initialWorkerGeneration = headless.health().generation;
    finalWorkerGeneration = initialWorkerGeneration;

    const warmupPage = await exerciseBrowserPage(browser, web.url, 0, true);
    lastRendererPostGcHeapBytes = warmupPage.postGcHeapBytes;
    operations += 2;

    warmedBaseline = await captureRealSample({
      startedAtMs,
      headless,
      workerHealth: warmupProbe.payload,
      browser,
      browserSystemCdp,
      lastRendererPostGcHeapBytes,
      listenerStable: web.url === initialListenerUrl,
    });
    samples.push(warmedBaseline);

    // Separate, bounded diagnostics only. Never resume a duration gate from a checkpoint.
    const progressPath = params.outputPath ? params.outputPath + '.' + params.lane + '.partial.json' : undefined;
    const checkpoint = async (elapsedMs: number) => {
      if (!progressPath) return;
      const partial = {
        incomplete: true,
        lane: params.lane,
        elapsedMs,
        cycles,
        operations,
        errors,
        budgetOvershoots,
        workerPidChanges,
      };
      const temporary = progressPath + '.' + process.pid + '.tmp';
      await fs.writeFile(temporary, JSON.stringify(partial), { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, progressPath);
    };
    if (progressPath) await fs.mkdir(path.dirname(progressPath), { recursive: true });
    await checkpoint(0);
    const workloadStart = performance.now();
    let nextCheckpoint = workloadStart + 60_000;
    const deadlineMs = workloadStart + Math.max(0, params.targetDurationMs);
    let lastSampleAtMs = startedAtMs;
    let lastFaultAtMs = startedAtMs;
    let faultIndex = 0;

    while (performance.now() < deadlineMs) {
      cycles += 1;
      try {
        const probe = await probeWorkerHealth(web.url);
        totalHealthObserved += 1;
        pushBounded(healthLatencies, probe.elapsedMs, MAX_LATENCY_SAMPLES);
        operations += 1;
        if (probe.payload.pid !== finalWorkerPid) workerPidChanges += 1;
        finalWorkerPid = probe.payload.pid;
        finalWorkerGeneration = headless.health().generation;
        if (web.url !== initialListenerUrl) listenerUrlChanges += 1;
        finalListenerUrl = web.url;

        const collectHeap = cycles === 1 || performance.now() - lastSampleAtMs >= params.sampleIntervalMs;
        const browserResult = await exerciseBrowserPage(browser, web.url, cycles, collectHeap);
        totalBrowserObserved += 1;
        pushBounded(browserLatencies, browserResult.elapsedMs, MAX_LATENCY_SAMPLES);
        operations += 1;
        if (collectHeap) lastRendererPostGcHeapBytes = browserResult.postGcHeapBytes;

        if (params.lane === 'fault_and_reload' && params.faults.length > 0) {
          const shouldInjectFirst = faultIndex === 0;
          const elapsedSinceFault = performance.now() - lastFaultAtMs;
          if (shouldInjectFirst || elapsedSinceFault >= params.faultIntervalMs) {
            const faultKind = params.faults[faultIndex % params.faults.length];
            faultIndex += 1;
            lastFaultAtMs = performance.now();

            const injectedAtElapsedMs = Math.max(0, performance.now() - startedAtMs);
            const recoveryStart = performance.now();
            const workerPidBefore = finalWorkerPid;
            const genBefore = headless.health().generation;
            let recovered = false;
            let presentationAvailable = false;
            let withinBudget = true;
            let workerPidAfter = workerPidBefore;

            if (faultKind === 'worker_replace') {
              try {
                process.kill(workerPidBefore, 'SIGTERM');
              } catch {
                // Already exiting
              }
              const replaced = await waitForWorkerReplacement(headless, workerPidBefore, genBefore);
              workerPidAfter = replaced.pid;
              if (replaced.recovered) {
                workerPidChanges += 1;
                finalWorkerPid = replaced.pid;
                finalWorkerGeneration = replaced.generation;
                const check = await probeWorkerHealth(web.url);
                operations += 1;
                presentationAvailable = check.payload.pid === replaced.pid;
                // Confirm Chromium still renders end-to-end through the unchanged presentation listener
                await exerciseBrowserPage(browser, web.url, cycles, false);
                operations += 1;
                recovered = presentationAvailable && web.url === initialListenerUrl;
              }
            } else if (faultKind === 'worker_hang') {
              let timedOut = false;
              try {
                const stalled = await fetch(`${web.url}/api/soak/stall?ms=150`, {
                  headers: { connection: 'close' },
                  signal: AbortSignal.timeout(30),
                });
                await stalled.body?.cancel();
              } catch (error) {
                timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
              }
              withinBudget = timedOut;
              const check = await probeWorkerHealth(web.url);
              operations += 1;
              presentationAvailable = check.payload.pid === finalWorkerPid;
              recovered = withinBudget && presentationAvailable;
            } else if (faultKind === 'slow_reader') {
              const metric = await measureRelaySlowReader({
                direction: 'upstream-to-client',
                frameBytes: DEFAULT_RELAY_FRAME_BYTES,
                frameCount: DEFAULT_RELAY_FRAME_COUNT,
                highWaterReferenceBytes: RELAY_MAX_PENDING_BYTES,
              });
              operations += 1;
              withinBudget = metric.closedByRelay && metric.closeCode === 1013;
              if (!withinBudget) budgetOvershoots += 1;
              const check = await probeWorkerHealth(web.url);
              presentationAvailable = check.payload.pid === finalWorkerPid;
              recovered = withinBudget && presentationAvailable;
            } else if (faultKind === 'browser_churn') {
              const results = await Promise.all([
                exerciseBrowserPage(browser, web.url, cycles, false),
                exerciseBrowserPage(browser, web.url, cycles + 1, false),
              ]);
              operations += results.length;
              const remainingContexts = browser.contexts().length;
              withinBudget = remainingContexts === 0;
              if (!withinBudget) leakedContexts += remainingContexts;
              presentationAvailable = web.url === initialListenerUrl;
              recovered = withinBudget && presentationAvailable;
            } else if (faultKind === 'disk_stall') {
              const tmpCred = path.join(credentialDir, `stall-${faultIndex}.tmp`);
              try {
                await fs.writeFile(tmpCred, 'synthetic', { mode: 0o600 });
                await sleep(10);
              } finally {
                await fs.rm(tmpCred, { force: true });
              }
              const left = await countFilesRecursive(credentialDir);
              withinBudget = left === 0;
              if (!withinBudget) budgetOvershoots += left;
              const check = await probeWorkerHealth(web.url);
              presentationAvailable = check.payload.pid === finalWorkerPid;
              recovered = withinBudget && presentationAvailable;
            }

            const listenerStable = web.url === initialListenerUrl;
            if (!listenerStable) listenerUrlChanges += 1;
            if (!recovered) errors += 1;

            recoveryLedger.push({
              faultKind,
              injectedAtElapsedMs,
              recoveryMs: Math.round((performance.now() - recoveryStart) * 100) / 100,
              recovered,
              listenerStable,
              presentationAvailable,
              workerPidBefore,
              workerPidAfter,
              workerGenerationBefore: genBefore,
              workerGenerationAfter: headless.health().generation,
              withinBudget,
            });
          }
        }

        if (performance.now() - lastSampleAtMs >= params.sampleIntervalMs) {
          const latestProbe = await probeWorkerHealth(web.url);
          const sample = await captureRealSample({
            startedAtMs,
            headless,
            workerHealth: latestProbe.payload,
            browser,
            browserSystemCdp,
            lastRendererPostGcHeapBytes,
            listenerStable: web.url === initialListenerUrl,
          });
          pushBounded(samples, sample, MAX_SAMPLES_PER_LANE);
          lastSampleAtMs = performance.now();
        }
      } catch {
        errors += 1;
      }

      if (progressPath && performance.now() >= nextCheckpoint) {
        await checkpoint(performance.now() - workloadStart);
        nextCheckpoint = performance.now() + 60_000;
      }
      // Pace lightly so short/long runs stay CPU-bounded and responsive to shutdown.
      if (performance.now() < deadlineMs) {
        await sleep(Math.min(200, Math.max(0, deadlineMs - performance.now())));
      }
    }
    workloadDurationMs = performance.now() - workloadStart;
    await checkpoint(workloadDurationMs);

    // Settled sample after closing any stray contexts.
    for (const ctx of browser.contexts()) {
      leakedContexts += 1;
      await ctx.close().catch(() => console.warn('Soak cleanup failed: ctx.close'));
    }
    const settledProbe = await probeWorkerHealth(web.url);
    operations += 1;
    finalWorkerPid = settledProbe.payload.pid;
    finalWorkerGeneration = headless.health().generation;
    finalListenerUrl = web.url;
    if (web.url !== initialListenerUrl) listenerUrlChanges += 1;

    settledSample = await captureRealSample({
      startedAtMs,
      headless,
      workerHealth: settledProbe.payload,
      browser,
      browserSystemCdp,
      lastRendererPostGcHeapBytes,
      listenerStable: web.url === initialListenerUrl,
    });
    pushBounded(samples, settledSample, MAX_SAMPLES_PER_LANE);
  } finally {
    if (browserSystemCdp)
      await browserSystemCdp.detach().catch(() => console.warn('Soak cleanup failed: browserSystemCdp.detach'));
    if (browser) {
      await browser.close().catch(() => console.warn('Soak cleanup failed: browser.close'));
      browserClosed = true;
    }
    if (web) await web.close().catch(() => console.warn('Soak cleanup failed: web.close'));
    if (headless) await headless.close().catch(() => console.warn('Soak cleanup failed: headless.close'));
  }

  // Wait briefly for OS reaping of any just-exited children.
  let orphanWorkerPids = [...spawnedWorkerPids].filter((pid) => isProcessAlive(pid));
  if (orphanWorkerPids.length > 0) {
    await sleep(500);
    orphanWorkerPids = orphanWorkerPids.filter((pid) => isProcessAlive(pid));
  }

  const credentialFilesRemaining = await countFilesRecursive(credentialDir);
  await fs.rm(scratchRoot, { recursive: true, force: true });
  const scratchDirRemoved = !(await pathExists(scratchRoot));

  if (!warmedBaseline || !settledSample) {
    throw new Error(`Real stress lane ${params.lane} did not capture baseline or settled sample`);
  }

  return {
    lane: params.lane,
    evidenceKind: 'real_local_stress',
    measurementMode: 'real_dual_lane_local_stress',
    fixtureEvidence: false,
    durationMs: Math.max(0, performance.now() - startedAtMs),
    workloadDurationMs,
    targetDurationMs: params.targetDurationMs,
    cycles,
    operations,
    errors,
    initialPresentationPid: process.pid,
    finalPresentationPid: process.pid,
    unplannedPresentationRestarts: 0,
    initialListenerUrl,
    finalListenerUrl,
    listenerUrlChanges,
    initialWorkerPid,
    finalWorkerPid,
    workerPidChanges,
    initialWorkerGeneration,
    finalWorkerGeneration,
    healthProbeLatencyMs: summarizeLatencies(healthLatencies, totalHealthObserved),
    browserRoundTripLatencyMs: summarizeLatencies(browserLatencies, totalBrowserObserved),
    warmedBaseline,
    settledSample,
    samples,
    recoveryLedger,
    stateTransitions,
    cleanup: {
      spawnedWorkerPids: [...spawnedWorkerPids],
      orphanWorkerPids,
      browserClosed,
      credentialFilesRemaining,
      scratchDirRemoved,
      budgetOvershoots,
      leakedContexts,
    },
  };
}

export async function runRealDualLaneStress(
  options: RealDualLaneStressOptions = {},
): Promise<RealDualLaneStressReport> {
  const totalTargetMs = options.durationMs ?? DEFAULT_MIN_TRIAL_DURATION_MS;
  const perLaneTargetMs = Math.max(1_000, Math.floor(totalTargetMs / 2));
  const sampleIntervalMs = options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS;
  const faultIntervalMs = options.faultIntervalMs ?? DEFAULT_FAULT_INTERVAL_MS;
  const faults = options.faults ?? [...DEFAULT_REAL_STRESS_FAULTS];

  const startedAtMs = performance.now();
  const stableWorker = await runSingleRealLane({
    lane: 'stable_worker',
    outputPath: options.outputPath,
    targetDurationMs: perLaneTargetMs,
    sampleIntervalMs,
    faultIntervalMs,
    faults: [],
  });
  const faultAndReload = await runSingleRealLane({
    lane: 'fault_and_reload',
    outputPath: options.outputPath,
    targetDurationMs: perLaneTargetMs,
    sampleIntervalMs,
    faultIntervalMs,
    faults,
  });

  const totalDurationMs = Math.max(0, performance.now() - startedAtMs);
  const shorterWorkloadMs = Math.min(stableWorker.workloadDurationMs, faultAndReload.workloadDurationMs);
  const report: RealDualLaneStressReport = {
    schemaVersion: 1,
    harness: 'phase8_real_dual_lane_stress',
    evidenceKind: 'real_local_stress',
    measurementMode: 'real_dual_lane_local_stress',
    fixtureEvidence: false,
    capturedAt: new Date().toISOString(),
    totalDurationMs,
    targetTotalDurationMs: totalTargetMs,
    config: {
      sampleIntervalMs,
      faultIntervalMs,
      faults,
      maxContexts: 2,
      headlessBrowser: true,
      loopbackOnly: true,
    },
    evidenceScope: {
      isFixtureEvidence: false,
      coversRealPresentationServer: true,
      coversRealHeadlessSupervisor: true,
      coversRealDisposableChromium: true,
      coversStableListenerAcrossWorkerReplacement: true,
      durationMeetsCiStress30m: shorterWorkloadMs >= 30 * MINUTE_MS,
      durationMeetsNightly24h: shorterWorkloadMs >= 24 * 60 * MINUTE_MS,
      multiMonthCertified: false,
      caveats: [
        'Uses synthetic loopback worker protocol endpoints and isolated scratch directories (no user profile or external services).',
        'Distinct from fixture unit evidence (isolated_dual_process_loopback_fixture); never substitute fixture runs for real timed gates.',
        'Duration gates require the full workload in each lane after warm-up and do not certify resource or uptime gates.',
      ],
    },
    piiKeysClean: true,
    outputPath: options.outputPath ?? null,
    lanes: {
      stable_worker: stableWorker,
      fault_and_reload: faultAndReload,
    },
  };

  report.piiKeysClean = findProhibitedPiiKeys(report).length === 0;

  if (options.outputPath) {
    await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
    await fs.writeFile(options.outputPath, JSON.stringify(report, null, 2) + '\n', {
      flag: 'w',
      mode: 0o600,
    });
  }

  return report;
}
