import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Cause, Context, Deferred, Duration, Effect, Exit, References } from 'effect';
import { systemPreferences } from 'electron';

import { AgentDesktopProtocolError, ComputerUseBackendError } from '../../dataTypes/computerUseErrors';
import { DesktopLifecycleFailure } from '../../dataTypes/desktopErrors';

const desktopLogContext = Context.make(References.MinimumLogLevel, 'Info');
const logWarning = (message: string) => Effect.runSyncWith(desktopLogContext)(Effect.logWarning(message));

async function runPreservingError<A>(effect: Effect.Effect<A, DesktopLifecycleFailure>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.squash(exit.cause);
  throw failure instanceof DesktopLifecycleFailure ? failure.original : failure;
}
import {
  computerUseAccess,
  type ComputerUseBackend,
  type ComputerUseHeard,
  type ComputerUseStopResult,
} from '../../types/computerUse';
import { record as cliRecord, runAgentDesktop } from './agentDesktopCli';
import { captureAgentDesktopWindow } from './agentDesktopScreenshot';
import { startAgentDesktopSession } from './agentDesktopSession';
import { createComputerUseTrace } from './agentDesktopTrace';
import { createAgentDesktopWrapper, probeAgentDesktop, type AgentDesktopAction } from './agentDesktopWrapper';
import { startLiveSession } from './liveDesktopSession';
import { modelScreenshot } from './modelScreenshot';

const MAX_HELPER_OUTPUT_BYTES = 8 * 1024 * 1024;
const HELPER_TIMEOUT_MS = 15_000;
/** Listening ends by itself when nobody has asked for the sound for this long. */
const LISTENER_IDLE_MS = 10 * 60_000;
/** A look at the screen never waits longer than this for the sound. */
const LISTENER_REPLY_MS = 1_000;
/** A long recording is closed and its microphone mixed in after access has already ended. */
const RECORDING_FINISH_MS = 150_000;

type HelperResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string; readonly code?: string };

// Helper failures raised before any dispatch, so the broker may recover from them. Anything else stays an untyped failure.
const RECOVERABLE_HELPER_CODES = new Set(['stale_request', 'unsupported_action', 'action_unconfirmed']);
const MAX_HELPER_ERROR_LENGTH = 512;
type Recorder = {
  readonly process: ChildProcessWithoutNullStreams;
  readonly completion: Promise<void>;
  output: string;
  errors: string;
};
type ActiveHelper = {
  readonly sessionId: string;
  readonly grantId: string;
  readonly runId: string;
  readonly activation: unknown;
  readonly authorizationPath: string;
  readonly operations: Set<ChildProcessWithoutNullStreams>;
  /** Absent when the person did not approve a recording. */
  readonly recorder?: Recorder;
  captureSealed?: boolean;
  listener?: SoundListener;
  readonly trace?: ReturnType<typeof createComputerUseTrace>;
  /** Present only for approved-window grants: CLI routing bound to the approved window at activation. */
  readonly window?: WindowRoute;
};

type BackgroundHelper = ActiveHelper & {
  readonly target: ApprovedWindow;
  readonly generation: number;
  readonly control: boolean;
  uncertain?: boolean;
  snapshot?: {
    id: string;
    refs: Map<string, { fingerprint: string; actions: string[] }>;
  };
};

type ApprovedWindow = {
  readonly applicationName: string;
  readonly bundleId: string;
  readonly processId: number;
  readonly windowId: string;
  readonly windowTitle: string;
};
type WindowRoute = {
  readonly approved: ApprovedWindow;
  readonly processInstance: string;
  readonly wrapper: ReturnType<typeof createAgentDesktopWrapper>;
  readonly session: Awaited<ReturnType<typeof startAgentDesktopSession>>;
  readonly abort: AbortController;
  latestSnapshotId?: string;
  visibleRefs?: ReadonlySet<string>;
};

export interface MacOsComputerUseBackendOptions {
  readonly helperPath?: string;
  readonly agentDesktopPath?: string;
}

function helperPath(override?: string): string {
  return override ?? path.join(process.resourcesPath, 'native', 'po-computer-use-helper');
}

/**
 * macOS knows a capture client by its file, and two processes from one file cut off each other's connection until both
 * time out. Listening and recording outlive a look at the screen, so each runs from its own copy of the helper.
 */
function helperCopy(name: 'po-computer-use-sound' | 'po-computer-use-recorder', override?: string): string {
  return path.join(path.dirname(helperPath(override)), name);
}

function agentDesktopPath(override?: string): string {
  return override ?? path.join(process.resourcesPath, 'native', 'agent-desktop');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function approvedWindow(activation: unknown): ApprovedWindow | undefined {
  const target = record(record(activation)?.target);
  // Targets without a window ID never reach the CLI; the Swift helper rejects them at observation.
  if (target === undefined || target.scope === 'desktop' || target.windowId === undefined) return undefined;
  const windowId =
    typeof target.windowId === 'string' && /^[0-9]+$/u.test(target.windowId) ? `w-${target.windowId}` : target.windowId;
  if (
    typeof target.applicationName !== 'string' ||
    target.applicationName === '' ||
    typeof target.bundleId !== 'string' ||
    target.bundleId === '' ||
    !Number.isSafeInteger(target.processId) ||
    typeof windowId !== 'string' ||
    !/^w-[0-9]+$/u.test(windowId) ||
    typeof target.windowTitle !== 'string'
  )
    throw new ComputerUseBackendError({ code: 'target_invalid', message: 'The approved window grant is incomplete.' });
  return {
    applicationName: target.applicationName,
    bundleId: target.bundleId,
    processId: target.processId as number,
    windowId,
    windowTitle: target.windowTitle,
  };
}

/**
 * Re-reads the live inventory and requires exactly the approved window. Neither Swift nor agent-desktop v1.3.1
 * offers a window-generation token, so this is a point-in-time check of pid, process_instance, bundle, app name,
 * window ID and exact title. The window ID or title can still change between this check and dispatch; agent-desktop
 * itself validates the process instance when it dispatches a ref. Any mismatch, duplicate or malformed row fails closed.
 */
async function verifyApprovedWindow(
  executable: string,
  stateRoot: string,
  approved: ApprovedWindow,
  expectedInstance: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const lost = () =>
    new ComputerUseBackendError({ code: 'target_lost', message: 'The approved window is no longer available.' });
  const list = async (command: 'list-apps' | 'list-windows', key: 'apps' | 'windows') => {
    try {
      const result = await runAgentDesktop(executable, [command, `--app=${approved.applicationName}`], command, {
        cwd: stateRoot,
        env: { AGENT_DESKTOP_HOME: stateRoot },
        signal,
        timeoutMs: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const rows = result.ok ? result.data[key] : undefined;
      if (Array.isArray(rows)) return rows.map(cliRecord);
    } catch (error) {
      if (error instanceof AgentDesktopProtocolError && error.cancelled)
        throw new ComputerUseBackendError({ code: 'request_cancelled', message: 'The desktop request was cancelled.' });
    }
    throw lost();
  };
  const apps = (await list('list-apps', 'apps')).filter((row) => row?.pid === approved.processId);
  const app = apps[0];
  if (
    apps.length !== 1 ||
    app?.bundle_id !== approved.bundleId ||
    typeof app.process_instance !== 'string' ||
    app.process_instance === ''
  )
    throw lost();
  const windows = (await list('list-windows', 'windows')).filter((row) => row?.id === approved.windowId);
  const window = windows[0];
  if (
    windows.length !== 1 ||
    window?.title !== approved.windowTitle ||
    window.app_name !== approved.applicationName ||
    window.pid !== approved.processId ||
    window.process_instance !== app.process_instance ||
    window.visible === false ||
    window.minimized === true ||
    (expectedInstance !== undefined && app.process_instance !== expectedInstance)
  )
    throw lost();
  return app.process_instance;
}

interface SoundListener {
  /** What other apps played since the last call, up to the latest pause. */
  take(): Promise<ComputerUseHeard>;
  stop(): void;
}

/** The helper keeps the sound in memory. It ends with the grant, or when nobody asks for the sound any more. */
function startListener(executable: string, activation: unknown): SoundListener {
  const child = spawn(executable, ['listen'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting: ((heard: ComputerUseHeard) => void)[] = [];
  let output = '';
  let started = false;
  let failure: string | undefined;
  const stop = () => child.kill('SIGKILL');
  const idle = setTimeout(stop, LISTENER_IDLE_MS);
  const ended = () => {
    clearTimeout(idle);
    for (const answer of waiting.splice(0)) answer(failure ? { soundFailed: failure } : {});
  };
  // A listener that ends takes its pipe with it. The next request sees that it has ended.
  child.stdin.on('error', () => logWarning('Computer use helper input failed.'));
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
    for (let end = output.indexOf('\n'); end >= 0; end = output.indexOf('\n')) {
      const line = output.slice(0, end);
      output = output.slice(end + 1);
      let sound: unknown;
      try {
        sound = record(decodeResponse(line))?.sound;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        continue;
      }
      if (started) waiting.shift()?.(typeof sound === 'string' ? { sound } : {});
      started = true;
    }
  });
  child.once('error', (error) => {
    failure = error.message;
    ended();
  });
  child.once('close', ended);
  child.stdin.write(JSON.stringify(activation) + '\n');
  return {
    take() {
      if (child.exitCode !== null || child.signalCode !== null)
        return Promise.resolve(failure ? { soundFailed: failure } : {});
      idle.refresh();
      return Effect.runPromise(
        Effect.callback<ComputerUseHeard>((resume) => {
          const late = setTimeout(() => resume(Effect.succeed({})), LISTENER_REPLY_MS);
          const listener = (heard: ComputerUseHeard) => {
            clearTimeout(late);
            resume(Effect.succeed(heard));
          };
          waiting.push(listener);
          child.stdin.write('\n');
          return Effect.sync(() => {
            clearTimeout(late);
            const index = waiting.indexOf(listener);
            if (index >= 0) waiting.splice(index, 1);
          });
        }),
      );
    },
    stop,
  };
}

function recorderState({ recorder, captureSealed }: ActiveHelper) {
  if (!recorder) return undefined;
  const { exitCode, signalCode } = recorder.process;
  if (signalCode !== null || (exitCode !== null && exitCode !== 0)) return 'error';
  return captureSealed || exitCode === 0 ? 'ended' : 'active';
}

function normalizeObservation(value: unknown, active: ActiveHelper, includeScreenshot = true): unknown {
  const recording = recorderState(active);
  const observation = record(value);
  const target = record(record(active.activation)?.target);
  const screenshot = record(observation?.screenshot);
  const desktop = target?.scope === 'desktop';
  if (
    typeof observation?.snapshotId !== 'string' ||
    !Array.isArray(observation.elements) ||
    (!desktop &&
      (typeof target?.applicationName !== 'string' ||
        typeof target.bundleId !== 'string' ||
        typeof target.windowId !== 'string' ||
        typeof target.windowTitle !== 'string')) ||
    (includeScreenshot && (typeof screenshot?.data !== 'string' || screenshot.mimeType !== 'image/png'))
  )
    throw new Error('The macOS helper returned an invalid observation.');
  return {
    runId: active.runId,
    snapshotId: observation.snapshotId,
    // Desktop elements carry their own application, so the observation names the scope instead.
    ...(desktop
      ? {
          targetGeneration: 'desktop',
          applicationName: 'Desktop',
          bundleId: 'desktop',
          windowTitle: 'Whole desktop',
        }
      : {
          targetGeneration: `${String(target?.processId)}:${String(target?.windowId)}`,
          applicationName: target?.applicationName,
          bundleId: target?.bundleId,
          windowTitle: target?.windowTitle,
        }),
    elements: observation.elements,
    ...(desktop && Array.isArray(observation.openApps)
      ? { openApps: observation.openApps.filter((name) => typeof name === 'string') }
      : {}),
    ...(includeScreenshot && screenshot
      ? { screenshot: modelScreenshot(Buffer.from(String(screenshot.data), 'base64')) }
      : {}),
    ...(observation.truncated === true ? { truncated: true } : {}),
    ...(Number.isSafeInteger(observation.nextOffset) ? { nextOffset: observation.nextOffset } : {}),
    // Access outlives capture. A failed writer is not a size-limit stop.
    ...(recording === 'ended' || recording === 'error' ? { recordingEnded: true } : {}),
    ...(recording === 'error' ? { recordingFailed: true } : {}),
  };
}
function decodeResponse(output: string): unknown {
  const response = JSON.parse(output) as HelperResponse;
  if (!response.ok) throw new Error(response.error);
  return response.result;
}

/** Maps a bounded structured failure from a nonzero helper exit; returns undefined when the output is not one. */
function decodeHelperFailure(output: string): Error | undefined {
  if (output === '' || output.length > MAX_HELPER_OUTPUT_BYTES) return undefined;
  let failure: { ok?: unknown; error?: unknown; code?: unknown } | null;
  try {
    failure = JSON.parse(output) as typeof failure;
  } catch {
    return undefined;
  }
  if (
    typeof failure !== 'object' ||
    failure === null ||
    failure.ok !== false ||
    typeof failure.error !== 'string' ||
    failure.error === '' ||
    failure.error.length > MAX_HELPER_ERROR_LENGTH
  )
    return undefined;
  // Unknown or absent codes stay terminal but still surface the helper's detail.
  if (typeof failure.code !== 'string' || !RECOVERABLE_HELPER_CODES.has(failure.code)) return new Error(failure.error);
  return new ComputerUseBackendError({
    code: failure.code as 'stale_request' | 'unsupported_action' | 'action_unconfirmed',
    message: failure.error,
  });
}

function verifiedProbe(value: unknown): unknown {
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as { protocolVersion?: unknown }).protocolVersion !== 1 ||
    (value as { architecture?: unknown }).architecture !== 'arm64'
  )
    throw new Error('The macOS helper capability probe is incompatible.');
  return value;
}

export async function hasInputMonitoring() {
  try {
    return record(await runHelper(helperPath(), 'input_monitoring', {}))?.granted === true;
  } catch {
    return false;
  }
}
function stopResult(value: unknown, mode: 'legacy' | 'record' | 'ephemeral' = 'legacy'): ComputerUseStopResult {
  if (typeof value !== 'object' || value === null || (value as { stopped?: unknown }).stopped !== true)
    throw new Error('The macOS helper returned an invalid stop result.');
  if (mode === 'ephemeral') {
    if (Object.keys(value).length !== 1) throw new Error('Unexpected ephemeral artifacts.');
    return { stopped: true };
  }
  if (mode === 'record' && Object.keys(value).length !== 2) throw new Error('Unexpected Live artifacts.');
  const artifact = (value as { artifact?: Record<string, unknown> }).artifact;
  if (
    artifact === undefined ||
    artifact.kind !== 'screen_recording' ||
    typeof artifact.path !== 'string' ||
    artifact.path === '' ||
    artifact.contentType !== 'video/mp4' ||
    (mode === 'record'
      ? artifact.audioScope !== 'none'
      : artifact.audioScope !== 'target_application' && artifact.audioScope !== 'target_application_and_microphone')
  )
    throw new Error('The macOS helper returned an invalid recording artifact.');
  return {
    stopped: true,
    artifact: {
      kind: 'screen_recording',
      path: artifact.path,
      contentType: 'video/mp4',
      audioScope: artifact.audioScope as NonNullable<ComputerUseStopResult['artifact']>['audioScope'],
    },
  };
}
function runHelper(
  executable: string,
  operation: string,
  payload: unknown,
  signal?: AbortSignal,
  processes?: Set<ChildProcessWithoutNullStreams>,
  timeoutMs = HELPER_TIMEOUT_MS,
): Promise<unknown> {
  signal?.throwIfAborted();
  return runPreservingError(
    Effect.callback<unknown, DesktopLifecycleFailure>((resume) => {
      const child = spawn(executable, [operation], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      processes?.add(child);
      let output = '';
      let errors = '';
      let settled = false;
      let overflow = false;
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        processes?.delete(child);
      };
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      const timeout = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      const abort = () => child.kill('SIGTERM');
      signal?.addEventListener('abort', abort, { once: true });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        output += chunk;
        if (output.length > MAX_HELPER_OUTPUT_BYTES) {
          overflow = true;
          child.kill('SIGKILL');
        }
      });
      child.stderr.on('data', (chunk: string) => (errors += chunk));
      child.once('error', (original) => finish(() => resume(Effect.fail(new DesktopLifecycleFailure({ original })))));
      // 'close' fires after stdio drains, so a structured failure written just before exit is never lost.
      child.once('close', (code) => {
        finish(() => {
          if (signal?.aborted === true)
            resume(
              Effect.fail(
                new DesktopLifecycleFailure({ original: new Error('The macOS helper request was cancelled.') }),
              ),
            );
          else if (code !== 0)
            resume(
              Effect.fail(
                new DesktopLifecycleFailure({
                  original:
                    (overflow ? undefined : decodeHelperFailure(output)) ??
                    new Error(errors || `The macOS helper exited with code ${String(code)}.`),
                }),
              ),
            );
          else {
            try {
              resume(Effect.succeed(decodeResponse(output)));
            } catch (original) {
              resume(Effect.fail(new DesktopLifecycleFailure({ original })));
            }
          }
        });
      });
      child.stdin.end(JSON.stringify(payload ?? {}));
      if (signal?.aborted === true) abort();
      return Effect.sync(() => {
        settled = true;
        cleanup();
      });
    }),
  );
}

/** Names why the recorder ended badly, from its structured failure, last stderr line or exit status. */
function recorderFailure(recording: Recorder): string {
  const reported = decodeHelperFailure(recording.output.trim().split('\n').at(-1) ?? '')?.message;
  const stderr = recording.errors.trim().split('\n').at(-1);
  const status = `exit code ${String(recording.process.exitCode)}, signal ${String(recording.process.signalCode)}`;
  return (reported ?? (stderr ? `${stderr} (${status})` : status)).slice(0, MAX_HELPER_ERROR_LENGTH);
}

async function finishRecording({ recorder: recording, grantId }: ActiveHelper): Promise<void> {
  if (recording === undefined) return;
  if (recording.process.exitCode === null && recording.process.signalCode === null) recording.process.kill('SIGINT');
  await runPreservingError(
    Effect.tryPromise({
      try: () => recording.completion,
      catch: (original) => new DesktopLifecycleFailure({ original }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(RECORDING_FINISH_MS),
        orElse: () =>
          Effect.suspend(() => {
            recording.process.kill('SIGKILL');
            return Effect.fail(
              new DesktopLifecycleFailure({ original: new Error('The macOS helper did not stop in time.') }),
            );
          }),
      }),
    ),
  );
  if (recording.process.exitCode !== 0) throw new Error(`Recording finalization failed: ${recorderFailure(recording)}`);
  const result = stopResult(decodeResponse(recording.output.trim().split('\n').at(-1) ?? ''));
  if (result.artifact?.path !== path.join(os.tmpdir(), 'po-computer-use', grantId, 'recording.mp4'))
    throw new Error('Invalid recording location.');
}

/** Keeps the cause, which is the only record of why a take was discarded. */
function finalizationError(error: unknown): Error {
  const cause = (error instanceof Error ? error.message : String(error)).slice(0, MAX_HELPER_ERROR_LENGTH);
  return new Error(`The native recording could not be finalized: ${cause}`);
}

async function closeRoute(route: WindowRoute | undefined): Promise<void> {
  if (route === undefined) return;
  route.abort.abort();
  await route.session.close();
}

const routeSignal = (route: WindowRoute, signal?: AbortSignal) =>
  signal === undefined ? route.abort.signal : AbortSignal.any([signal, route.abort.signal]);

async function prepareRecording(grantId: string) {
  const stagingRoot = path.join(os.tmpdir(), 'po-computer-use');
  await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const stagingStat = await fs.lstat(stagingRoot);
  if (!stagingStat.isDirectory() || stagingStat.isSymbolicLink() || (stagingStat.mode & 0o077) !== 0)
    throw new Error('Recording staging is not private.');
  for (const entry of await fs.readdir(stagingRoot, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory() || !/^[a-zA-Z0-9-]{1,128}$/u.test(entry.name)) continue;
    const candidate = path.join(stagingRoot, entry.name);
    const stat = await fs.lstat(candidate);
    if (!stat.isSymbolicLink() && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000)
      await fs.rm(candidate, { recursive: true, force: true });
  }
  const stagingDirectory = path.join(stagingRoot, grantId);
  await fs.mkdir(stagingDirectory, { mode: 0o700 });
  return stagingDirectory;
}
export function createMacOsComputerUseBackend(options: MacOsComputerUseBackendOptions = {}): ComputerUseBackend {
  const executable = helperPath(options.helperPath);
  let active: ActiveHelper | undefined;
  // These grants never create CLI cursor sessions and cannot reach Live or the ordinary action path.
  const background = new Map<string, BackgroundHelper>();
  // ScreenCaptureKit can disconnect overlapping clients running from the same binary.
  // Queue only screenshot-bearing observations; AX-only reads stay independent.
  let captureQueue = Promise.resolve();
  function captureBackground(grant: BackgroundHelper, payload: unknown, signal?: AbortSignal) {
    const result = captureQueue.then(() => {
      if (background.get(grant.grantId) !== grant) throw new Error('Background grant revoked.');
      return observeBackground(grant, payload, signal);
    });
    captureQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async function observeBackground(grant: BackgroundHelper, payload: unknown, signal?: AbortSignal) {
    grant.snapshot = undefined;
    const query = record(payload);
    if (query?.root !== undefined || query?.skeleton === true)
      throw new ComputerUseBackendError({
        code: 'unsupported_action',
        message: 'Use label, role or offset rather than a subtree in background mode.',
      });
    const raw = record(
      await runHelper(
        executable,
        'background_observe',
        {
          target: grant.target,
          generation: grant.generation,
          authorizationPath: grant.authorizationPath,
          request: payload,
        },
        signal,
        grant.operations,
      ),
    );
    if (!Array.isArray(raw?.elements) || background.get(grant.grantId) !== grant || signal?.aborted)
      throw new Error('Background observation unavailable.');
    const refs = new Map<string, { fingerprint: string; actions: string[] }>();
    const id = randomUUID();
    const elements = raw.elements.map((item: unknown) => {
      const node = record(item);
      if (
        !node ||
        typeof node.ref !== 'string' ||
        typeof node.role !== 'string' ||
        typeof node.fingerprint !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(node.fingerprint) ||
        refs.has(node.ref) ||
        node.secure !== false ||
        !Array.isArray(node.actions)
      )
        throw new Error('Invalid background observation.');
      const actions: string[] =
        grant.control && !grant.uncertain && node.enabled === true && node.ref !== ''
          ? node.actions.filter(
              (kind: unknown) =>
                typeof kind === 'string' && ['set_value', 'expand', 'collapse', 'scroll'].includes(kind),
            )
          : [];
      refs.set(node.ref, { fingerprint: node.fingerprint, actions });
      // No digest, raw field contents or unapproved native actions leave the helper boundary.
      return {
        ref: node.ref || 'window',
        role: node.role,
        label: node.label,
        enabled: node.enabled === true,
        secure: false,
        actions,
        ...(actions.includes('set_value') ? { value: '' } : {}),
      };
    });
    const observation = normalizeObservation(
      { ...raw, snapshotId: id, elements },
      grant,
      query?.includeScreenshot !== false,
    );
    grant.snapshot = { id, refs };
    return observation;
  }

  async function actBackground(grant: BackgroundHelper, payload: unknown, signal?: AbortSignal) {
    const action = record(payload);
    const snapshot = grant.snapshot;
    const node = typeof action?.elementRef === 'string' ? snapshot?.refs.get(action.elementRef) : undefined;
    if (grant.uncertain)
      throw new ComputerUseBackendError({
        code: 'outcome_uncertain',
        message: 'Background control stopped after an unconfirmed action. Inspect the result. Do not repeat it.',
      });
    if (!snapshot || snapshot.id !== action?.snapshotId || !node)
      throw new ComputerUseBackendError({ code: 'stale_request', message: 'Observe the approved window again.' });
    if (
      !grant.control ||
      typeof action.kind !== 'string' ||
      !node.actions.includes(action.kind) ||
      action.sensitiveBundleId !== undefined ||
      (action.kind === 'scroll' && action.amount !== 'page' && action.amount !== 'line')
    )
      throw new ComputerUseBackendError({
        code: 'unsupported_action',
        message: 'Not available in background mode. No action sent.',
      });
    signal?.throwIfAborted();
    grant.snapshot = undefined;
    try {
      const result = record(
        await runHelper(
          executable,
          'background_act',
          {
            target: grant.target,
            generation: grant.generation,
            authorizationPath: grant.authorizationPath,
            fingerprint: node.fingerprint,
            request: action,
          },
          signal,
          grant.operations,
        ),
      );
      if (background.get(grant.grantId) !== grant || signal?.aborted || result?.applied !== true)
        throw new Error('Missing receipt.');
      return { applied: true };
    } catch (error) {
      if (error instanceof ComputerUseBackendError && ['unsupported_action', 'stale_request'].includes(error.code))
        throw error;
      grant.uncertain = true;
      throw new ComputerUseBackendError({
        code: 'outcome_uncertain',
        message: 'The background action could not be confirmed. Inspect the result. Do not repeat it.',
      });
    }
  }
  let activating = false;
  const sealedSessions = new Set<string>();
  let live: ReturnType<typeof startLiveSession> | undefined;
  let listeners: Parameters<NonNullable<ComputerUseBackend['subscribeLive']>> | undefined;
  function session(input: { sessionId: string; grantId: string }) {
    if (!live || input.sessionId !== live.sessionId || input.grantId !== live.grantId)
      throw new Error('Invalid Live grant.');
    return live;
  }
  async function terminate(grantId: string) {
    const current = live;
    if (!current) return true;
    if (current.grantId !== grantId || !(await current.terminate())) return false;
    if (live === current) live = undefined;
    return true;
  }

  return {
    recordingStatus(grantId) {
      return active?.grantId === grantId ? recorderState(active) : undefined;
    },
    async status() {
      const permissions = {
        accessibility: systemPreferences.isTrustedAccessibilityClient(false),
        screenRecording: systemPreferences.getMediaAccessStatus('screen'),
      };
      try {
        const probe = verifiedProbe(await runHelper(executable, 'probe', {}));
        // Approved-window grants route observe and act through it; the whole-desktop scope still uses the Swift helper (no CLI equivalent of its cross-app tree).
        const agentDesktop = await Promise.resolve()
          .then(() => probeAgentDesktop(agentDesktopPath(options.agentDesktopPath)))
          .then(
            (result) => ({ status: 'available', version: result.version }),
            () => ({ status: 'unavailable' }),
          );
        return {
          platform: process.platform,
          ...permissions,
          nativeAdapter: 'available',
          probe,
          agentDesktop,
        };
      } catch (error) {
        return {
          platform: process.platform,
          ...permissions,
          nativeAdapter: 'unavailable',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    subscribeLive(event, frame) {
      listeners = [event, frame];
    },
    emergencyStop: terminate,
    async control(grantId, method, params) {
      if (!live && method === 'seal' && params.keepActiveForInput === true) {
        const recording = active;
        const epoch = params.minEpoch;
        if (
          !recording ||
          recording.grantId !== grantId ||
          typeof epoch !== 'number' ||
          !Number.isSafeInteger(epoch) ||
          epoch < 1
        )
          throw new Error('Invalid capture seal.');
        recording.captureSealed = true;
        recording.listener?.stop();
        sealedSessions.add(recording.sessionId);
        // The legacy Swift recorder has no daemon control socket. A validated
        // final receipt AND successful process exit are its capture barrier.
        await recording.trace?.seal();
        await finishRecording(recording);
        if (active !== recording) throw new Error('Grant revoked during seal.');
        return { event: 'seal_ack', epoch };
      }
      if (!live || live.grantId !== grantId) throw new Error('Invalid Live grant.');
      return await live.call(method, params);
    },
    async targets(includeDisplays) {
      const targets = await runHelper(executable, 'targets', {});
      if (!includeDisplays) return targets;
      const displays = record(await runHelper(executable, 'list_displays', {}))?.displays;
      if (!Array.isArray(targets) || !Array.isArray(displays)) throw new Error('Invalid Live targets.');
      return [...targets, ...displays];
    },
    async activate(input) {
      if (sealedSessions.has(input.sessionId)) throw new Error('Computer capture is sealed after sensitive input.');
      if (live || active !== undefined || activating)
        throw new Error('The macOS computer-use helper is already active.');
      if (!/^[a-zA-Z0-9-]{1,128}$/u.test(input.grantId)) throw new Error('Invalid recording grant.');
      const activation = record(input.payload);
      if (activation?.execution === 'background') {
        const approved = approvedWindow(activation);
        const access = computerUseAccess(activation);
        if (
          !approved ||
          access.hear ||
          access.record ||
          activation.grantMode !== undefined ||
          activation.traceConsent === true ||
          background.has(input.grantId) ||
          [...background.values()].some(
            (grant) =>
              grant.sessionId === input.sessionId ||
              grant.target.processId === approved.processId ||
              grant.target.bundleId.toLowerCase() === approved.bundleId.toLowerCase() ||
              grant.target.windowId === approved.windowId.slice(2),
          )
        )
          throw new Error('Invalid or busy background window.');
        const target = { ...approved, windowId: approved.windowId.slice(2) };
        activating = true;
        try {
          const receipt = record(await runHelper(executable, 'background_open', { target }, input.signal));
          const generation = receipt?.generation;
          if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0)
            throw new Error('Update the Mac helper for background window access.');
          input.signal?.throwIfAborted();
          const authorizationPath = path.join(os.tmpdir(), `po-computer-use-${randomUUID()}.grant`);
          await fs.writeFile(authorizationPath, input.grantId, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
          background.set(input.grantId, {
            sessionId: input.sessionId,
            grantId: input.grantId,
            runId: input.runId,
            activation: input.payload,
            authorizationPath,
            operations: new Set(),
            generation,
            target,
            control: access.control,
          });
          return { recording: false, execution: 'background' };
        } finally {
          activating = false;
        }
      }
      if (background.size || activation?.execution !== undefined)
        throw new Error('Exclusive desktop access unavailable.');
      if (activation?.grantMode === 'live_desktop') {
        input.signal?.throwIfAborted();
        const { grantMode, retention, capabilities, cursorSpeed, target } = activation;
        live = startLiveSession(executable, input.sessionId, input.grantId, retention === 'record', (event) =>
          listeners?.[0](event),
        );
        try {
          if (retention === 'record') await prepareRecording(input.grantId);
          const result = await session(input).call(
            'hello',
            {
              requestId: activation.requestId,
              grantMode,
              retention,
              capabilities,
              cursorSpeed,
              target,
              expiresAt: input.expiresAt,
            },
            input.signal,
          );
          if (record(result)?.epoch !== 1 || record(result)?.liveDesktopProtocol !== 11)
            throw new Error('Update the Live Desktop helper.');
          return result;
        } catch (error) {
          await terminate(input.grantId);
          throw error;
        }
      }
      activating = true;
      let route: WindowRoute | undefined;
      try {
        const approved = approvedWindow(input.payload);
        if (approved !== undefined) {
          const cli = agentDesktopPath(options.agentDesktopPath);
          await probeAgentDesktop(cli, input.signal);
          const session = await startAgentDesktopSession(cli, input.signal);
          const abort = new AbortController();
          try {
            const processInstance = await verifyApprovedWindow(
              cli,
              session.stateRoot,
              approved,
              undefined,
              input.signal,
            );
            route = {
              approved,
              processInstance,
              session,
              abort,
              wrapper: createAgentDesktopWrapper(cli, session),
            };
          } catch (error) {
            await session.close().catch(() => logWarning('Computer use session close failed.'));
            throw error;
          }
        }
        const recorded = computerUseAccess(input.payload).record;
        // The recorder's own start proves the helper runs. Without one, prove it before the person's approval is used.
        if (!recorded) verifiedProbe(await runHelper(executable, 'probe', {}, input.signal));
        const stagingDirectory = recorded ? await prepareRecording(input.grantId) : undefined;
        const authorizationPath = path.join(os.tmpdir(), `po-computer-use-${randomUUID()}.grant`);
        await fs.writeFile(authorizationPath, input.grantId, {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        });
        if (stagingDirectory === undefined) {
          active = {
            sessionId: input.sessionId,
            grantId: input.grantId,
            runId: input.runId,
            activation: input.payload,
            authorizationPath,
            operations: new Set(),
            window: route,
          };
          return { recording: false };
        }
        const child = spawn(helperCopy('po-computer-use-recorder', options.helperPath), ['record'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const completionDeferred = Deferred.makeUnsafe<void>();
        const completion = Effect.runPromise(Deferred.await(completionDeferred));
        const recorder: Recorder = { process: child, completion, output: '', errors: '' };
        const recording: ActiveHelper = {
          sessionId: input.sessionId,
          grantId: input.grantId,
          runId: input.runId,
          activation: input.payload,
          authorizationPath,
          ...(route !== undefined && record(input.payload)?.traceConsent === true
            ? { trace: createComputerUseTrace(stagingDirectory) }
            : {}),
          operations: new Set(),
          recorder,
          window: route,
        };
        active = recording;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          recorder.output += chunk;
          if (Buffer.byteLength(recorder.output) > MAX_HELPER_OUTPUT_BYTES) child.kill('SIGKILL');
        });
        child.stderr.on('data', (chunk: string) => {
          recorder.errors += chunk;
          if (Buffer.byteLength(recorder.errors) > MAX_HELPER_OUTPUT_BYTES) child.kill('SIGKILL');
        });
        // The receipt can still be in stdout at process exit. Wait for the pipes to drain.
        child.once('close', () => Deferred.doneUnsafe(completionDeferred, Exit.void));
        child.once('error', () => Deferred.doneUnsafe(completionDeferred, Exit.void));
        const activation = {
          grantId: input.grantId,
          runId: input.runId,
          expiresAt: input.expiresAt,
          payload: input.payload,
        };
        child.stdin.end(JSON.stringify(activation));
        try {
          return await runPreservingError(
            Effect.callback<unknown, DesktopLifecycleFailure>((resume) => {
              const abort = () => child.kill('SIGTERM');
              const onData = () => {
                const newline = recorder.output.indexOf('\n');
                if (newline < 0) return;
                cleanup();
                try {
                  const started = decodeResponse(recorder.output.slice(0, newline));
                  if (record(started)?.recording !== true)
                    throw new Error('The recording helper did not confirm capture.');
                  resume(Effect.succeed(started));
                } catch (original) {
                  resume(Effect.fail(new DesktopLifecycleFailure({ original })));
                }
              };
              const onExit = (code: number | null) => {
                cleanup();
                resume(
                  Effect.fail(
                    new DesktopLifecycleFailure({
                      original: new Error(
                        recorder.errors ||
                          `The macOS recording helper exited with code ${String(code)} before starting.`,
                      ),
                    }),
                  ),
                );
              };
              const onError = (original: Error) => {
                cleanup();
                resume(Effect.fail(new DesktopLifecycleFailure({ original })));
              };
              const cleanup = () => {
                input.signal?.removeEventListener('abort', abort);
                child.stdout.off('data', onData);
                child.off('close', onExit);
                child.off('error', onError);
              };
              input.signal?.addEventListener('abort', abort, { once: true });
              child.stdout.on('data', onData);
              child.once('close', onExit);
              child.once('error', onError);
              if (input.signal?.aborted === true) abort();
              onData();
              return Effect.sync(cleanup);
            }),
          );
        } catch (error) {
          if (active === recording) active = undefined;
          await fs.rm(authorizationPath, { force: true });
          child.kill('SIGTERM');
          await fs.rm(stagingDirectory, { recursive: true, force: true });
          throw error;
        }
      } catch (error) {
        if (route !== undefined && active?.window !== route)
          await closeRoute(route).catch(() => logWarning('Computer use route close failed.'));
        throw error;
      } finally {
        activating = false;
      }
    },
    async verifyWindow(input) {
      return session(input).call('verify_window', { epoch: input.epoch, bounds: input.bounds }, input.signal);
    },
    async observe(input) {
      const window = background.get(input.grantId);
      if (window) {
        if (window.sessionId !== input.sessionId) throw new Error('Invalid background grant.');
        return record(input.payload)?.includeScreenshot === false
          ? observeBackground(window, input.payload, input.signal)
          : captureBackground(window, input.payload, input.signal);
      }
      if (live) return await session(input).call('observe', record(input.payload) ?? {}, input.signal);
      const recording = active;
      if (recording === undefined || recording.sessionId !== input.sessionId || recording.grantId !== input.grantId)
        throw new Error('The macOS computer-use helper is not active for this grant.');
      if (recording.captureSealed) throw new Error('Computer capture is sealed after sensitive input.');
      const route = recording.window;
      if (route !== undefined) {
        const cli = agentDesktopPath(options.agentDesktopPath);
        const signal = routeSignal(route, input.signal);
        const { approved } = route;
        const query = record(input.payload);
        const root = typeof query?.root === 'string' ? query.root : undefined;
        if (root !== undefined && route.visibleRefs?.has(root) !== true)
          throw new ComputerUseBackendError({
            code: 'stale_request',
            message: 'The root ref must come from the current observation.',
          });
        const label = typeof query?.label === 'string' ? query.label.toLowerCase() : undefined;
        const role = typeof query?.role === 'string' ? query.role.toLowerCase() : undefined;
        const offset =
          typeof query?.offset === 'number' && Number.isSafeInteger(query.offset) ? Math.max(0, query.offset) : 0;
        const limit =
          typeof query?.limit === 'number' && Number.isSafeInteger(query.limit)
            ? Math.min(500, Math.max(1, query.limit))
            : 500;
        await verifyApprovedWindow(cli, route.session.stateRoot, approved, route.processInstance, signal);
        const snapshot = await route.wrapper.snapshot(
          {
            app: approved.applicationName,
            windowId: approved.windowId,
            windowTitle: approved.windowTitle,
            ...(query?.skeleton === true ? { skeleton: true } : {}),
            ...(root === undefined ? {} : { root }),
          },
          signal,
        );
        // Supersede old refs even if this observation fails before publication.
        route.latestSnapshotId = undefined;
        route.visibleRefs = undefined;
        const wantsScreenshot = query?.includeScreenshot !== false;
        let pixels: { mimeType: 'image/png'; data: string } | undefined;
        if (wantsScreenshot) {
          const output = path.join(route.session.stateRoot, `observe-${randomUUID()}.png`);
          try {
            const { bytes } = await captureAgentDesktopWindow({
              executable: cli,
              session: route.session,
              windowId: approved.windowId,
              output,
              signal,
            });
            pixels = { mimeType: 'image/png', data: bytes.toString('base64') };
          } finally {
            await fs.rm(output, { force: true });
          }
        }
        // A swap during the capture would pair this window's elements with another window's pixels.
        await verifyApprovedWindow(cli, route.session.stateRoot, approved, route.processInstance, signal);
        const matches = snapshot.elements.filter(
          (element) =>
            (label === undefined || element.name?.toLowerCase().includes(label) === true) &&
            (role === undefined || element.role.toLowerCase() === role || `ax${element.role.toLowerCase()}` === role),
        );
        const page = matches.slice(offset, offset + limit);
        route.latestSnapshotId = snapshot.snapshotId;
        route.visibleRefs = new Set(page.map(({ ref }) => ref));
        return normalizeObservation(
          {
            snapshotId: snapshot.snapshotId,
            elements: page.map(({ ref, role, name, states, availableActions }) => {
              const flags = states?.map((state) => state.toLowerCase()) ?? [];
              const enabled = !flags.includes('disabled') && !flags.includes('protected');
              const secure = flags.includes('secure');
              const names = availableActions?.map((action) => action.toLowerCase().replace(/[_ -]/gu, '')) ?? [];
              const actions = new Set<string>();
              const nativeActions: string[] = [];
              if (enabled && secure) {
                if (names.includes('setvalue')) actions.add('set_value');
              } else if (enabled) {
                for (const [capability, kind] of [
                  ['click', 'press'],
                  ['focus', 'focus'],
                  ['setvalue', 'set_value'],
                  ['scroll', 'scroll'],
                  ['scrollto', 'scroll_to'],
                  ['expand', 'expand'],
                  ['collapse', 'collapse'],
                  ['toggle', 'toggle'],
                  ['check', 'check'],
                  ['uncheck', 'uncheck'],
                  ['select', 'select'],
                  ['type', 'type'],
                ])
                  if (names.includes(capability)) actions.add(kind);
                if (names.includes('click')) nativeActions.push('AXPress');
                if (names.includes('rightclick')) nativeActions.push('AXShowMenu');
                if (nativeActions.length !== 0) actions.add('perform');
              }
              return {
                ref,
                role,
                ...(name === undefined ? {} : { label: name }),
                enabled,
                secure,
                actions: [...actions],
                nativeActions,
              };
            }),
            screenshot: pixels,
            ...(!snapshot.complete || offset + limit < matches.length ? { truncated: true } : {}),
            ...(offset + limit < matches.length ? { nextOffset: offset + limit } : {}),
          },
          recording,
          wantsScreenshot,
        );
      }
      const observation = await runHelper(
        executable,
        'observe',
        {
          activation: recording.activation,
          authorizationPath: recording.authorizationPath,
          request: input.payload,
        },
        input.signal,
        recording.operations,
      );
      return normalizeObservation(observation, recording, record(input.payload)?.includeScreenshot !== false);
    },
    async hear(input) {
      const recording = active;
      if (recording === undefined || recording.sessionId !== input.sessionId || recording.grantId !== input.grantId)
        return {};
      if (!input.on || recording.captureSealed) {
        recording.listener?.stop();
        recording.listener = undefined;
        return {};
      }
      recording.listener ??= startListener(helperCopy('po-computer-use-sound', options.helperPath), {
        grantId: recording.grantId,
        runId: recording.runId,
        payload: recording.activation,
      });
      return recording.listener.take();
    },
    async act(input) {
      const window = background.get(input.grantId);
      if (window) {
        if (window.sessionId !== input.sessionId) throw new Error('Invalid background grant.');
        return actBackground(window, input.payload, input.signal);
      }
      // The separate window route uses text. Both Swift entry points use value.
      const action = record(input.payload);
      // Never emulate a guarded key via typing, a CLI shortcut or the pinned Live route.
      if (action?.kind === 'key_press' && (live || active?.window || active?.captureSealed))
        throw new ComputerUseBackendError({
          code: 'unsupported_action',
          message: 'Key delivery requires native exclusive control.',
        });
      const nativeAction =
        action?.kind === 'type'
          ? { kind: 'type', snapshotId: action.snapshotId, elementRef: action.elementRef, value: action.text }
          : input.payload;
      if (live)
        return await session(input).call(
          'act',
          { action: nativeAction, sequence: input.sequence, epoch: input.epoch, executionFence: input.executionFence },
          input.signal,
        );
      const recording = active;
      if (recording === undefined || recording.sessionId !== input.sessionId || recording.grantId !== input.grantId)
        throw new Error('The macOS computer-use helper is not active for this grant.');
      const sensitiveBundleId = record(input.payload)?.sensitiveBundleId;
      const route = recording.window;
      if (route !== undefined && record(input.payload)?.kind !== 'launch') {
        if (sensitiveBundleId !== undefined && input.signal?.aborted === true)
          throw new Error('Sensitive computer input failed.');
        const { approved } = route;
        const { kind, snapshotId, elementRef, ...rest } = record(input.payload) ?? {};
        if (
          typeof elementRef !== 'string' ||
          snapshotId !== route.latestSnapshotId ||
          route.visibleRefs?.has(elementRef) !== true ||
          !elementRef.startsWith(`@${String(snapshotId)}:`)
        )
          throw new ComputerUseBackendError({
            code: 'stale_request',
            message: 'The element ref belongs to an older observation.',
          });
        const signal = routeSignal(route, input.signal);
        await verifyApprovedWindow(
          agentDesktopPath(options.agentDesktopPath),
          route.session.stateRoot,
          approved,
          route.processInstance,
          signal,
        );
        if (active !== recording) throw new Error('The computer-use grant was revoked.');
        const request = {
          app: approved.applicationName,
          windowId: approved.windowId,
          ref: elementRef,
          action: { kind, ...rest } as AgentDesktopAction,
        };
        if (sensitiveBundleId === undefined) {
          const started = Date.now();
          let outcome: 'succeeded' | 'failed' | 'uncertain' = 'failed';
          try {
            const result = await route.wrapper.act(request, signal);
            outcome = 'succeeded';
            return result;
          } catch (error) {
            if (error instanceof ComputerUseBackendError && error.code === 'outcome_uncertain') outcome = 'uncertain';
            throw error;
          } finally {
            if (recording.trace !== undefined && !recording.captureSealed && active === recording) {
              const executable = agentDesktopPath(options.agentDesktopPath);
              const captureSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
              await recording.trace
                .record(
                  {
                    executable,
                    session: route.session,
                    windowId: approved.windowId,
                    signal: captureSignal,
                  },
                  input.sequence,
                  started,
                  outcome,
                  () =>
                    verifyApprovedWindow(
                      executable,
                      route.session.stateRoot,
                      approved,
                      route.processInstance,
                      captureSignal,
                    ),
                )
                .catch(() => logWarning('Computer use optional trace recording failed.')); // Optional evidence must not change the action result.
            }
          }
        }
        // Fail closed: any problem before or during a secret write surfaces as one sanitized error.
        try {
          if (typeof sensitiveBundleId !== 'string' || sensitiveBundleId !== approved.bundleId || kind !== 'set_value')
            throw new Error('Sensitive computer target is unavailable.');
          const cli = agentDesktopPath(options.agentDesktopPath);
          const probe = record(verifiedProbe(await runHelper(executable, 'probe', {}, signal, recording.operations)));
          if (probe?.sensitiveInput !== true) throw new Error('Sensitive computer input requires an updated helper.');
          await route.wrapper.act(
            {
              ...request,
              sensitive: {
                beforeDispatch: async () => {
                  // Seal first so a failure leaves capture closed; no value is sent until the MP4 is finalized.
                  recording.captureSealed = true;
                  recording.listener?.stop();
                  sealedSessions.add(input.sessionId);
                  await recording.trace?.seal();
                  await finishRecording(recording);
                  signal.throwIfAborted();
                  if (active !== recording) throw new Error('The computer-use grant was revoked.');
                  await verifyApprovedWindow(cli, route.session.stateRoot, approved, route.processInstance, signal);
                  signal.throwIfAborted();
                  if (active !== recording) throw new Error('The computer-use grant was revoked.');
                },
              },
            },
            signal,
          );
          return { applied: true };
        } catch {
          throw new Error('Sensitive computer input failed.');
        }
      }
      try {
        if (sensitiveBundleId !== undefined) {
          const target = record(record(recording.activation)?.target);
          if (
            typeof sensitiveBundleId !== 'string' ||
            target?.scope === 'desktop' ||
            target?.bundleId !== sensitiveBundleId
          )
            throw new Error('Sensitive computer target is unavailable.');
          const probe = record(
            verifiedProbe(await runHelper(executable, 'probe', {}, input.signal, recording.operations)),
          );
          if (probe?.sensitiveInput !== true)
            throw new Error('Sensitive computer input requires an updated native helper.');
          recording.captureSealed = true;
          recording.listener?.stop();
          sealedSessions.add(input.sessionId);
          // No value reaches an app until ScreenCaptureKit and audio capture have exited successfully.
          await finishRecording(recording);
        }
        input.signal?.throwIfAborted();
        if (active !== recording) throw new Error('The computer-use grant was revoked.');
        const result = await runHelper(
          executable,
          // Launching opens an app rather than acting on an observed element, so the helper checks it on its own path.
          record(input.payload)?.kind === 'launch' ? 'launch' : 'act',
          {
            activation: recording.activation,
            authorizationPath: recording.authorizationPath,
            request: nativeAction,
          },
          input.signal,
          recording.operations,
        );
        return recording.captureSealed ? { applied: true } : result;
      } catch (error) {
        if (recording.captureSealed || sensitiveBundleId !== undefined)
          throw new Error('Sensitive computer input failed.');
        throw error;
      }
    },
    async stop(input): Promise<ComputerUseStopResult> {
      const window = background.get(input.grantId);
      if (window) {
        if (window.sessionId !== input.sessionId) throw new Error('Invalid background grant.');
        background.delete(input.grantId);
        window.snapshot = undefined;
        for (const operation of window.operations) if (operation.exitCode === null) operation.kill('SIGKILL');
        await fs.rm(window.authorizationPath, { force: true });
        return { stopped: true };
      }
      if (live) {
        const current = session(input);
        const result = await current.call('shutdown', {}).catch(async (error: unknown) => {
          await terminate(input.grantId);
          throw error;
        });
        if (!(await terminate(input.grantId))) throw new Error('Live Desktop exit unconfirmed.');
        const receipt = stopResult(result, current.recorded ? 'record' : 'ephemeral');
        if (
          receipt.artifact &&
          receipt.artifact.path !== path.join(os.tmpdir(), 'po-computer-use', input.grantId, 'recording.mp4')
        )
          throw new Error('Invalid Live recording location.');
        return receipt;
      }
      const recording = active;
      if (recording === undefined || recording.sessionId !== input.sessionId || recording.grantId !== input.grantId)
        return { stopped: false };
      active = undefined;
      recording.listener?.stop();
      await fs.rm(recording.authorizationPath, { force: true });
      for (const operation of recording.operations) if (operation.exitCode === null) operation.kill('SIGKILL');
      // Emergency stop: cancel in-flight CLI commands first, tear the cursor session down after the recording ends.
      recording.window?.abort.abort();
      try {
        await recording.trace?.seal();
        await finishRecording(recording);
      } catch (error) {
        await closeRoute(recording.window).catch(() => logWarning('Computer use recording route close failed.'));
        await fs.rm(path.join(os.tmpdir(), 'po-computer-use', input.grantId), {
          recursive: true,
          force: true,
        });
        throw finalizationError(error);
      }
      await closeRoute(recording.window);
      if (recording.recorder === undefined) return { stopped: true };
      try {
        return {
          ...stopResult(decodeResponse(recording.recorder.output.trim().split('\n').at(-1) ?? '')),
          ...recording.trace?.receipt(),
        };
      } catch (error) {
        await fs.rm(path.join(os.tmpdir(), 'po-computer-use', input.grantId), {
          recursive: true,
          force: true,
        });
        throw finalizationError(error);
      }
    },
  };
}
