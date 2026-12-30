import { hasInputTemplate, parseInputTemplate, renderInputTemplate } from '@agimon-ai/po-config/inputTemplate';
import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Cause, Effect } from 'effect';
import type { TSchema } from 'typebox';
import { Check, Errors } from 'typebox/value';

import {
  IOS_NAMESPACE,
  LOG_DEFAULT_LINES,
  LOG_DEFAULT_SECONDS,
  RECORDING_DEFAULT_SECONDS,
  SCREENSHOT_MAX_PIXELS,
  SETTLE_DEFAULT_MS,
  SETTLE_QUIET_MS,
  SWIPE_DEFAULT_MS,
  WAIT_DEFAULT_MS,
  WAIT_MAX_POLL_MS,
  WAIT_POLL_MS,
} from '../../constants/ios';
import { IosError } from '../../dataTypes/iosErrors';
import {
  AcquireDeviceSchema,
  AcquireSchema,
  BundleSchema,
  InstallSchema,
  LaunchSchema,
  LeaseOnlySchema,
  LogsSchema,
  ObserveSchema,
  OpenUrlSchema,
  PressButtonSchema,
  ReleaseSchema,
  SettleSchema,
  StartRecordingSchema,
  SwipeSchema,
  TapSchema,
  TypeTextSchema,
  WaitForSchema,
} from '../../schemas/ios';
import { center, matchElements, resolveTarget, toSnapshot } from '../accessibility';
import type { ElementQuery, IosElement, IosSnapshot } from '../accessibility/type';
import type { IosLease, IosPool } from '../devicePool/type';
import { invokeIos } from '../iosInvocation';
import type { ObserveLimits, SimHelper } from '../simHelper/type';
import type { IosNamespaceOptions } from './type';

interface TargetInput extends ElementQuery {
  readonly ref?: string;
  readonly nth?: number;
  readonly x?: number;
  readonly y?: number;
}

type Point = { x: number; y: number };

const hasQuery = (input: TargetInput) =>
  input.label !== undefined || input.role !== undefined || input.id !== undefined;

/** Which element or point a call names; at most one of a ref, a query or a point. `undefined` when none. */
function targetKind(input: TargetInput, call: string): 'ref' | 'query' | 'point' | undefined {
  const point = input.x !== undefined || input.y !== undefined;
  const kinds = [input.ref !== undefined, hasQuery(input), point].filter(Boolean).length;
  if (kinds > 1)
    throw new IosError({
      code: 'IOS_INVALID_ARGUMENT',
      reason: `ios.${call} takes a ref, a label/role/id query or x and y, not several.`,
    });
  if (point && (input.x === undefined || input.y === undefined)) {
    throw new IosError({ code: 'IOS_INVALID_ARGUMENT', reason: `ios.${call} needs both x and y.` });
  }
  if (input.nth !== undefined && !hasQuery(input))
    throw new IosError({ code: 'IOS_INVALID_ARGUMENT', reason: `ios.${call}: nth picks among query matches.` });
  if (input.ref !== undefined) return 'ref';
  if (hasQuery(input)) return 'query';
  return point ? 'point' : undefined;
}

const queryOf = (input: TargetInput): ElementQuery => ({
  ...(input.label === undefined ? {} : { label: input.label }),
  ...(input.role === undefined ? {} : { role: input.role }),
  ...(input.id === undefined ? {} : { id: input.id }),
});

/** Finger travel for a direction across the middle of `area`: `up` drags upward, scrolling content down the list. */
/** A swipe travels from 30% past the centre to 30% before it. */
const SWIPE_REACH = 0.3;

function swipeLine(
  area: { x: number; y: number; width: number; height: number },
  direction: 'up' | 'down' | 'left' | 'right',
) {
  const mid = center(area);
  const dx = Math.round(area.width * SWIPE_REACH);
  const dy = Math.round(area.height * SWIPE_REACH);
  const offsets = { up: [0, dy, 0, -dy], down: [0, -dy, 0, dy], left: [dx, 0, -dx, 0], right: [-dx, 0, dx, 0] }[
    direction
  ];
  return {
    from: { x: mid.x + (offsets[0] ?? 0), y: mid.y + (offsets[1] ?? 0) },
    to: { x: mid.x + (offsets[2] ?? 0), y: mid.y + (offsets[3] ?? 0) },
  };
}

const field = (key: string, value: string | undefined) =>
  value === undefined ? '' : ` ${key}=${JSON.stringify(value)}`;

/** One header line, then one line per element; JSON-quoted text so a newline in a label cannot split a line. */
function snapshotLines(snap: IosSnapshot): string {
  const lines = snap.elements.map((element) => {
    const { x, y, width, height } = element.frame;
    return [
      `${element.ref} ${element.role}`,
      element.label === undefined ? '' : ` ${JSON.stringify(element.label)}`,
      field('value', element.value),
      field('id', element.id),
      ` ${String(x)},${String(y)} ${String(width)}x${String(height)}`,
      element.enabled === false ? ' disabled' : '',
      element.focused ? ' focused' : '',
    ].join('');
  });
  const header = `# snapshotId=${snap.snapshotId} screen=${String(snap.screen.width)}x${String(snap.screen.height)} truncated=${String(snap.truncated)} elements=${String(snap.elements.length)}`;
  return `${[header, ...lines].join('\n')}\n`;
}

const clipText = (text: string | undefined, max: number) =>
  // safety-cap: explicit caller maxLabel display clip
  text === undefined || text.length <= max ? text : `${text.slice(0, max)}…`;

/** Shortens label, value and id for display only; refs and snapshotId were computed from the full text. */
function clipElement(element: IosElement, max: number): IosElement {
  const label = clipText(element.label, max);
  const value = clipText(element.value, max);
  const id = clipText(element.id, max);
  return {
    ...element,
    ...(label === undefined ? {} : { label }),
    ...(value === undefined ? {} : { value }),
    ...(id === undefined ? {} : { id }),
  };
}

const DISPOSED = 'iOS namespace run is disposed.';

const DECLARATIONS = `interface IosLease {
  leaseId: string;
  /** 'device' is approved physical hardware; accessibility/input additionally require ios.device.developmentTeam and USB. */
  kind: 'simulator' | 'device';
  udid: string;
  name: string;
  label?: string;
  acquiredAt: string;
}

/** Every lease-scoped call takes leaseId; omit it when this session holds exactly one lease. */
interface OnLease { leaseId?: string }

interface IosStatus {
  supported: boolean;
  deviceSet: string;
  maxBooted: number;
  effectiveMaxBooted: number;
  maxDevices: number;
  booted: number;
  queueDepth: number;
  devices: { udid: string; name: string; state: string; dirty: boolean; leased: boolean; leaseId?: string; label?: string }[];
  servers: { pid: number; self: boolean; alive: boolean; heartbeatAgeSeconds: number }[];
}

interface Point { x: number; y: number }
interface Frame { x: number; y: number; width: number; height: number }

interface IosElement {
  /** Stable while the element stays on screen; pass it back to tap, type or swipe. */
  ref: string;
  role: string;
  label?: string;
  value?: string;
  id?: string;
  frame: Frame;
  enabled?: boolean;
  focused?: boolean;
}

interface IosSnapshot {
  snapshotId: string;
  screen: { width: number; height: number };
  elements: IosElement[];
  /** True only when a maxElements, maxDepth or maxScanned you passed cut elements. */
  truncated: boolean;
}

/** A snapshot too big to return inline: one header line, then one element per line, read it by range. */
interface IosSnapshotFile {
  snapshotId: string;
  screen: { width: number; height: number };
  truncated: boolean;
  /** Lines: ref role "label" value="…" id="…" x,y wxh [disabled] [focused]; text is JSON-quoted. */
  savedPath: string;
  lineCount: number;
  bytes: number;
}

interface ObserveOptions {
  /** Limits for huge screens; unlimited by default. truncated reports whether they cut anything. */
  maxElements?: number;
  /** Levels of emitted (labeled or interactive) elements, not raw containers. */
  maxDepth?: number;
  /** Raw accessibility nodes read before stopping. */
  maxScanned?: number;
  /** Shortens label, value and id in the result only; refs still act on the full element. */
  maxLabel?: number;
  /** When set, results above this many UTF-8 bytes go to a file; unlimited inline by default so exec trims once. */
  inlineMaxBytes?: number;
  /** Forces inline or file output regardless of size. */
  output?: 'inline' | 'file';
}

/** label is a case-insensitive substring; role and id match exactly. */
interface ElementQuery { label?: string; role?: string; id?: string }
interface ElementRef extends ElementQuery { ref?: string; nth?: number }
type Target = ElementRef | Point;

declare const ios: {
  /** Host-owned artifact destination. Save a completed build here before registerBuild. */
  buildDirectory(): Promise<{ path: string }>;
  /** Explicit producer registration, artifact-relative path only. Does not publish a URL or prove install eligibility. */
  registerBuild(input: { artifactPath: string; name?: string }): Promise<{ id: string; name: string; size: number; artifactPath: string; registeredAt: string }>;
  /** The shared simulator pool: caps, devices, who holds them, and the queue. */
  status(): Promise<IosStatus>;
  /**
   * Leases a Po-owned simulator from the machine-wide pool, booting or creating one when needed, and queues
   * while the pool is full. Returns this session's existing lease unless separate is true. waitMs 0 fails at once.
   * Throws IOS_POOL_BUSY with the current holders when the wait runs out.
   */
  acquire(options?: { label?: string; separate?: boolean; waitMs?: number }): Promise<IosLease>;
  /** Returns the simulator. reset 'apps' (default) uninstalls what you installed; 'erase' wipes the device. */
  release(options?: OnLease & { reset?: 'apps' | 'erase' }): Promise<IosLease>;
  leases(): Promise<IosLease[]>;
  /** Installs a matching simulator or signed phone .app build (absolute path) and returns its bundle id. */
  install(options: OnLease & { path: string }): Promise<{ bundleId: string }>;
  uninstall(options: OnLease & { bundleId: string }): Promise<void>;
  launch(options: OnLease & { bundleId: string; args?: string[] }): Promise<{ pid?: number }>;
  terminate(options: OnLease & { bundleId: string }): Promise<{ wasRunning: boolean }>;
  /** Opens a URL or deep link in the simulator. */
  openUrl(options: OnLease & { url: string }): Promise<void>;
  /** Saves a PNG of the simulator or phone screen and shows it to the model. */
  screenshot(options?: OnLease): Promise<{ savedPath?: string; modelVisibilityWarning?: string }>;
  /** Starts recording the screen into the session artifacts: an mp4 on a simulator, a QuickTime .mov on a phone, which must be on USB and needs Camera access. It stops by itself after maxSeconds (default 600, max 3600). */
  startRecording(options?: OnLease & { maxSeconds?: number }): Promise<{ savedPath: string; maxSeconds: number }>;
  /** Finishes the lease's recording (or claims one maxSeconds already finished). Releasing the lease also stops it. */
  stopRecording(options?: OnLease): Promise<{ savedPath: string; bytes: number; durationMs: number }>;
  /** Recent unified log lines, newest last, optionally narrowed to one process or subsystem. On a phone: the stdout and stderr of the app last launched under the lease, without process or subsystem. */
  logs(options?: OnLease & { lastSeconds?: number; maxLines?: number; process?: string; subsystem?: string }): Promise<{ lines: string[]; truncated: boolean }>;

  /**
   * The on-screen accessibility tree, compacted: visible elements only, frames in points, secure values never read.
   * Pass label, role or id to filter. Use an element's ref, or a query, to act on it.
   * Big results come back as a line file (savedPath): read it with read({ path, offset, limit }) or grep.
   * Throws IOS_OBSERVE_TOO_LARGE when even the file would exceed the 8 MiB transport; pass maxElements or maxScanned.
   * Phone: first use builds and installs a signed XCUITest runner. Reads apps launched by this lease, else the home screen.
   */
  observe(options?: OnLease & ElementQuery & ObserveOptions): Promise<IosSnapshot | IosSnapshotFile>;
  /** Taps an element (by ref or query) at its center, or a point. Throws IOS_AMBIGUOUS with nth hints when a query matches several. */
  tap(target: OnLease & Target): Promise<{ x: number; y: number; ref?: string; label?: string }>;
  /** Types text, tapping the target first when given. Profile {{ env.NAME }} and {{ secrets.NAME }} interpolate host-side; secrets require an approved native app and suppress capture. submit presses return afterwards. */
  type(options: OnLease & Partial<Target> & { text: string; submit?: boolean }): Promise<void>;
  /** Swipes from one point to another, or in a direction across the screen or an element. up drags the finger upward. */
  swipe(options: OnLease & ElementRef & { from?: Point; to?: Point; direction?: 'up' | 'down' | 'left' | 'right'; durationMs?: number }): Promise<void>;
  /** Phone home, lock and Siri are unsupported. Use an explicit bottom-edge swipe to leave an app. */
  pressButton(options: OnLease & { button: 'home' | 'lock' | 'siri' | 'volumeUp' | 'volumeDown' }): Promise<void>;
  /** Polls until an element matching the query appears (or, with gone, disappears). Throws IOS_NO_MATCH on timeout (default 10 s). */
  waitFor(options: OnLease & ElementQuery & { gone?: boolean; timeoutMs?: number }): Promise<{ element?: IosElement; waitedMs: number }>;
  /** Polls until the screen stops changing for quietMs (default 500), up to timeoutMs (default 5 s). */
  settle(options?: OnLease & { timeoutMs?: number; quietMs?: number }): Promise<{ settled: boolean; snapshotId: string; waitedMs: number }>;

  /** Physical devices this Mac sees over CoreDevice, and whether a session holds them. */
  devices(): Promise<{ udid: string; name: string; model: string; osVersion: string; paired: boolean; connected: boolean; leased: boolean; leaseId?: string }[]>;
  /** Leases a paired, reachable physical device by UDID, reconnecting an idle tunnel. Asks the person first. */
  acquireDevice(options: { udid: string; label?: string }): Promise<IosLease>;
};`;

/** A physical device is the person's own hardware, so leasing one always asks them first. */
function createIosDeviceApproval(options: IosNamespaceOptions): PoApprovalPolicy {
  return {
    requirement: 'human',
    resolve: ([input]) => [parse(AcquireDeviceSchema, input, 'acquireDevice')],
    describe: async (input) => {
      const { udid } = parse<{ udid: string }>(AcquireDeviceSchema, input, 'acquireDevice');
      const pool = options.pool();
      if (pool === undefined)
        throw new IosError({ code: 'IOS_UNSUPPORTED_HOST', reason: 'The iOS pool is not running on this server.' });
      const device = (await pool.devices(options.owner)).find((candidate) => candidate.udid === udid);
      if (device === undefined)
        throw new IosError({
          code: 'IOS_INVALID_ARGUMENT',
          reason: 'The physical device is no longer visible. Call ios.devices().',
        });
      const content = `${device.name}\n${device.model}`;
      if (content.length > 65_536)
        throw new IosError({ code: 'IOS_INVALID_ARGUMENT', reason: 'Device description is too long.' });
      const longTarget = device.name.length > 300 || device.model.length > 300;
      const t = options.t ?? ((_key: string, fallback: string) => fallback);
      return {
        source: 'iOS',
        title: t('ios.approval.title', 'Use a physical iOS device'),
        summary: t(
          'ios.approval.summary',
          'Lease this physical device for this session and its subagents to install, launch, uninstall and control apps, capture its screen and read app logs.',
        ),
        details: [
          {
            label: t('ios.approval.device', 'Device'),
            value: device.name.length > 300 ? t('ios.approval.fullTarget', 'See full target below') : device.name,
          },
          {
            label: t('ios.approval.model', 'Model'),
            value: device.model.length > 300 ? t('ios.approval.fullTarget', 'See full target below') : device.model,
          },
          { label: t('ios.approval.udid', 'UDID'), value: udid },
          {
            label: t('ios.approval.duration', 'Duration'),
            value: t(
              'ios.approval.durationValue',
              'No fixed time limit. Ends on ios.release(), root session teardown, or server stop/reclamation.',
            ),
          },
          {
            label: t('ios.approval.controls', 'Controls'),
            value: t(
              'ios.approval.controlsValue',
              'Read accessibility, tap, type and swipe. Requires signing and USB; first use installs a temporary XCUITest runner, removed on release.',
            ),
          },
          {
            label: t('ios.approval.capture', 'Capture'),
            value: t(
              'ios.approval.captureValue',
              'Screenshots are saved in session artifacts and shown to the model. Screen recordings are saved in session artifacts.',
            ),
          },
          {
            label: t('ios.approval.logs', 'Logs'),
            value: t(
              'ios.approval.logsValue',
              'Read stdout and stderr of the app launched under this lease, not device-wide logs.',
            ),
          },
          {
            label: t('ios.approval.onRelease', 'On release'),
            value: t(
              'ios.approval.releaseValue',
              'Stops recording and removes the runner. Does not reset or erase the phone or automatically uninstall apps installed by this session.',
            ),
          },
        ],
        ...(longTarget ? { content } : {}),
      };
    },
  };
}

function parse<T>(schema: TSchema, value: unknown, call: string): T {
  const input = value ?? {};
  if (!Check(schema, input)) {
    const [first] = Errors(schema, input);
    throw new IosError({
      code: 'IOS_INVALID_ARGUMENT',
      reason: `Invalid ios.${call} arguments${first ? `: ${first.instancePath || '/'} ${first.message}` : ''}.`,
    });
  }
  return input as T;
}

/** Spread size for String.fromCharCode, kept under the engine argument limit. */
const BASE64_CHUNK = 0x8000;

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + BASE64_CHUNK));
  }
  return btoa(binary);
}

/** The `ios` code-mode namespace: lease a pool simulator, then install, launch, look and read logs on it. */
export function createIosNamespace(options: IosNamespaceOptions): PoCodemodeNamespace {
  const acquireLease: NonNullable<IosNamespaceOptions['acquireLease']> =
    options.acquireLease ?? ((signal, work) => work(signal));
  return {
    name: IOS_NAMESPACE,
    // Devices come from a pool every session shares, so driving one writes.
    access: {
      effect: 'write',
      members: {
        buildDirectory: { effect: 'read' },
        status: { effect: 'read' },
        leases: { effect: 'read' },
        logs: { effect: 'read' },
        observe: { effect: 'read' },
        waitFor: { effect: 'read' },
        settle: { effect: 'read' },
        devices: { effect: 'read' },
        screenshot: { effect: 'read' },
      },
    },
    summary:
      'Leased iOS simulators from a machine-wide pool shared by every Po session, and approved phones: ios.acquire() a device, install and launch an app, observe the accessibility tree, tap, type and swipe, take screenshots, record the screen and read logs, then ios.release().',
    declarations: DECLARATIONS,
    approval: { acquireDevice: createIosDeviceApproval(options) },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('iOS namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const pool = (): IosPool => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error(DISPOSED);
        const live = options.pool();
        if (live === undefined)
          throw new IosError({ code: 'IOS_UNSUPPORTED_HOST', reason: 'The iOS pool is not running on this server.' });
        return live;
      };
      const onLease = async <T>(leaseId: string | undefined, work: (lease: IosLease, live: IosPool) => Promise<T>) => {
        const live = pool();
        return live.withLease(options.owner, leaseId, (lease) => {
          run.signal.throwIfAborted();
          if (disposed) throw new Error(DISPOSED);
          return work(lease, live);
        });
      };
      /** As onLease, refusing physical devices for calls only simulators support so far. */
      const onSimulator = <T>(
        leaseId: string | undefined,
        call: string,
        work: (lease: IosLease, live: IosPool) => Promise<T>,
      ) =>
        onLease(leaseId, (lease, live) => {
          if (lease.kind === 'device') {
            throw new IosError({
              code: 'IOS_UNSUPPORTED_HOST',
              reason: `ios.${call} works on simulators only; this phone operation is not implemented.`,
            });
          }
          return work(lease, live);
        });
      const devicectlOf = (live: IosPool) => {
        if (live.devicectl === undefined) {
          throw new IosError({
            code: 'IOS_UNSUPPORTED_HOST',
            reason: 'Physical devices need devicectl, which this server does not run.',
          });
        }
        return live.devicectl;
      };
      const members: Record<string, unknown> = Object.create(null);
      members.buildDirectory = async () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error(DISPOSED);
        const builds = await options.builds?.();
        run.signal.throwIfAborted();
        if (disposed) throw new Error(DISPOSED);
        if (builds === undefined)
          throw new IosError({ code: 'IOS_UNSUPPORTED_HOST', reason: 'This host keeps no registered iOS builds.' });
        return { path: builds.artifactDirectory };
      };
      members.registerBuild = async (input: unknown) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error(DISPOSED);
        const builds = await options.builds?.();
        run.signal.throwIfAborted();
        if (disposed) throw new Error(DISPOSED);
        if (builds === undefined)
          throw new IosError({ code: 'IOS_UNSUPPORTED_HOST', reason: 'This host keeps no registered iOS builds.' });
        if (typeof input !== 'object' || input === null || Array.isArray(input))
          throw new IosError({
            code: 'IOS_INVALID_ARGUMENT',
            reason: 'ios.registerBuild needs artifactPath and optional name.',
          });
        const params = input as Record<string, unknown>;
        if (
          typeof params.artifactPath !== 'string' ||
          (params.name !== undefined && typeof params.name !== 'string') ||
          Object.keys(params).some((key) => key !== 'artifactPath' && key !== 'name')
        )
          throw new IosError({
            code: 'IOS_INVALID_ARGUMENT',
            reason: 'ios.registerBuild needs artifactPath and optional name only.',
          });
        return builds.register({
          artifactPath: params.artifactPath,
          ...(params.name === undefined ? {} : { name: params.name as string }),
        });
      };
      members.status = async () => pool().status(options.owner);
      members.acquire = async (input?: unknown) => {
        const params = parse<{ label?: string; separate?: boolean; waitMs?: number }>(AcquireSchema, input, 'acquire');
        return acquireLease(run.signal, (signal) => pool().acquire(options.owner, { ...params, signal }));
      };
      members.release = async (input?: unknown) => {
        const params = parse<{ leaseId?: string; reset?: 'apps' | 'erase' }>(ReleaseSchema, input, 'release');
        return pool().release(options.owner, params.leaseId, params.reset);
      };
      members.leases = async () => pool().leases(options.owner);
      members.install = async (input: unknown) => {
        const params = parse<{ path: string; leaseId?: string }>(InstallSchema, input, 'install');
        const appPath = params.path.replace(/\/+$/u, '');
        if (!(await options.files.exists(appPath)))
          throw new IosError({ code: 'IOS_INVALID_ARGUMENT', reason: `${appPath} does not exist.` });
        return onLease(params.leaseId, async (lease, live) => {
          const bundleId = await live.simctl.bundleIdOf(appPath, run.signal);
          if (lease.kind === 'device') {
            await devicectlOf(live).install(lease.udid, appPath, run.signal);
            return { bundleId };
          }
          await live.simctl.install(lease.udid, appPath, run.signal);
          await live.recordInstalled(lease.udid, bundleId);
          return { bundleId };
        });
      };
      members.uninstall = async (input: unknown) => {
        const params = parse<{ bundleId: string; leaseId?: string }>(BundleSchema, input, 'uninstall');
        await onLease(params.leaseId, async (lease, live) => {
          if (lease.kind === 'device') {
            await devicectlOf(live).uninstall(lease.udid, params.bundleId, run.signal);
            return;
          }
          await live.simctl.uninstall(lease.udid, params.bundleId, run.signal);
          await live.forgetInstalled(lease.udid, params.bundleId);
        });
      };
      members.launch = async (input: unknown) => {
        const params = parse<{ bundleId: string; args?: string[]; leaseId?: string }>(LaunchSchema, input, 'launch');
        return onLease(params.leaseId, async (lease, live) => {
          if (lease.kind === 'device') {
            await devicectlOf(live).launch(lease.udid, params.bundleId, params.args ?? [], run.signal);
            live.deviceRunner?.trackLaunched(lease.udid, params.bundleId);
            return {};
          }
          const pid = await live.simctl.launch(lease.udid, params.bundleId, params.args ?? [], run.signal);
          return pid === undefined ? {} : { pid };
        });
      };
      members.terminate = async (input: unknown) => {
        const params = parse<{ bundleId: string; leaseId?: string }>(BundleSchema, input, 'terminate');
        return onSimulator(params.leaseId, 'terminate', async (lease, live) => ({
          wasRunning: await live.simctl.terminate(lease.udid, params.bundleId, run.signal),
        }));
      };
      members.openUrl = async (input: unknown) => {
        const params = parse<{ url: string; leaseId?: string }>(OpenUrlSchema, input, 'openUrl');
        await onSimulator(params.leaseId, 'openUrl', (lease, live) =>
          live.simctl.openUrl(lease.udid, params.url, run.signal),
        );
      };
      members.screenshot = async (input?: unknown) => {
        const params = parse<{ leaseId?: string }>(LeaseOnlySchema, input, 'screenshot');
        return onLease(params.leaseId, async (lease, live) => {
          await live.assertCaptureAllowed?.(lease.udid);
          const directory = await options.files.directory('screenshots');
          if (directory === undefined) {
            throw new IosError({
              code: 'IOS_UNSUPPORTED_HOST',
              reason: 'This host keeps no session artifacts to save screenshots in.',
            });
          }
          const savedPath = `${directory}/ios-${lease.udid.slice(0, 8)}-${String(Date.now())}.png`;
          if (lease.kind === 'device') {
            await devicectlOf(live).screenshot(lease.udid, savedPath, SCREENSHOT_MAX_PIXELS, run.signal);
          } else {
            await live.simctl.screenshot(lease.udid, savedPath, SCREENSHOT_MAX_PIXELS, run.signal);
          }
          const shown = run.emitImage?.({
            data: base64(await options.files.readBinary(savedPath)),
            mimeType: 'image/png',
          }) ?? { emitted: false as const, warning: 'This host does not show code-mode images to the model.' };
          return { savedPath, ...(shown.emitted ? {} : { modelVisibilityWarning: shown.warning }) };
        });
      };
      const recorderOf = (live: IosPool) => {
        if (live.recorder === undefined)
          throw new IosError({ code: 'IOS_UNSUPPORTED_HOST', reason: 'Screen recording does not run on this server.' });
        return live.recorder;
      };
      members.startRecording = async (input?: unknown) => {
        const params = parse<{ leaseId?: string; maxSeconds?: number }>(StartRecordingSchema, input, 'startRecording');
        const maxSeconds = params.maxSeconds ?? RECORDING_DEFAULT_SECONDS;
        return onLease(params.leaseId, async (lease, live) => {
          await live.assertCaptureAllowed?.(lease.udid);
          const recorder = recorderOf(live);
          const directory = await options.files.directory('recordings');
          if (directory === undefined) {
            throw new IosError({
              code: 'IOS_UNSUPPORTED_HOST',
              reason: 'This host keeps no session artifacts to save recordings in.',
            });
          }
          const savedPath = `${directory}/${crypto.randomUUID()}.${lease.kind === 'device' ? 'mov' : 'mp4'}`;
          await recorder.start({ udid: lease.udid, kind: lease.kind, filePath: savedPath, maxSeconds });
          return { savedPath, maxSeconds };
        });
      };
      members.stopRecording = async (input?: unknown) => {
        const params = parse<{ leaseId?: string }>(LeaseOnlySchema, input, 'stopRecording');
        return onLease(params.leaseId, async (lease, live) => {
          await live.assertCaptureAllowed?.(lease.udid);
          const finished = await recorderOf(live).stop(lease.udid);
          if (finished === undefined) {
            throw new IosError({
              code: 'IOS_INVALID_ARGUMENT',
              reason: 'Nothing is recording on this lease; call ios.startRecording first.',
            });
          }
          const bytes = (await options.files.exists(finished.filePath))
            ? await options.files.size(finished.filePath)
            : 0;
          if (bytes === 0) {
            throw new IosError({
              code: 'IOS_COMMAND_FAILED',
              reason: `The recording at ${finished.filePath} is empty${finished.failure ? `: ${finished.failure}` : '.'}`,
            });
          }
          return { savedPath: finished.filePath, bytes, durationMs: finished.durationMs };
        });
      };
      members.logs = async (input?: unknown) => {
        const params = parse<{
          leaseId?: string;
          lastSeconds?: number;
          maxLines?: number;
          process?: string;
          subsystem?: string;
        }>(LogsSchema, input, 'logs');
        const predicate = [
          ...(params.process ? [`process == "${params.process}"`] : []),
          ...(params.subsystem ? [`subsystem == "${params.subsystem}"`] : []),
        ].join(' AND ');
        const maxLines = params.maxLines ?? LOG_DEFAULT_LINES;
        return onLease(params.leaseId, async (lease, live) => {
          await live.assertCaptureAllowed?.(lease.udid);
          if (lease.kind === 'device') {
            // Root-only `log collect` is out of reach: a phone has only the console of the app launched under the lease.
            if (predicate) {
              throw new IosError({
                code: 'IOS_INVALID_ARGUMENT',
                reason: 'On a phone ios.logs reads the launched app console only; process and subsystem do not apply.',
              });
            }
            const since = Date.now() - (params.lastSeconds ?? LOG_DEFAULT_SECONDS) * 1000;
            const all = devicectlOf(live)
              .consoleLines(lease.udid)
              .filter((entry) => entry.at >= since)
              .map((entry) => entry.line);
            return { lines: all.slice(-maxLines), truncated: all.length > maxLines };
          }
          const output = await live.simctl.logs(
            lease.udid,
            { lastSeconds: params.lastSeconds ?? LOG_DEFAULT_SECONDS, ...(predicate ? { predicate } : {}) },
            run.signal,
          );
          const all = output.split('\n').filter((line) => line.trim() !== '');
          return { lines: all.slice(-maxLines), truncated: all.length > maxLines };
        });
      };
      const helperOf = async (live: IosPool, lease: IosLease): Promise<SimHelper> => {
        if (lease.kind === 'device') {
          if (live.deviceRunner === undefined) {
            throw new IosError({
              code: 'IOS_HELPER_UNAVAILABLE',
              reason: 'Phone controls need a configured XCUITest device runner.',
            });
          }
          return live.deviceRunner.get(lease.udid, run.signal);
        }
        if (live.helper === undefined) {
          throw new IosError({
            code: 'IOS_HELPER_UNAVAILABLE',
            reason: 'Accessibility and touch need the iOS helper, which this server does not run.',
          });
        }
        return live.helper;
      };
      const snapshot = async (live: IosPool, lease: IosLease, limits: ObserveLimits = {}): Promise<IosSnapshot> => {
        await live.assertCaptureAllowed?.(lease.udid);
        return toSnapshot(await (await helperOf(live, lease)).observe(lease.udid, limits, run.signal));
      };
      /** The point a target names, resolved against a fresh snapshot so a stale ref fails instead of tapping blind. */
      const pointOf = async (live: IosPool, lease: IosLease, input: TargetInput, call: string) => {
        const kind = targetKind(input, call);
        if (kind === undefined) return undefined;
        if (kind === 'point') return { point: { x: input.x as number, y: input.y as number } };
        const element =
          kind === 'ref'
            ? resolveTarget(await snapshot(live, lease), { ref: input.ref as string })
            : resolveTarget(await snapshot(live, lease), {
                ...queryOf(input),
                ...(input.nth === undefined ? {} : { nth: input.nth }),
              });
        return { point: center(element.frame), element };
      };
      /** Polls the screen with backoff until `done` says stop or the deadline passes. */
      const poll = <T>(
        timeoutMs: number,
        done: (snap: IosSnapshot, waitedMs: number) => T | undefined,
        live: IosPool,
        lease: IosLease,
      ) =>
        invokeIos(
          options.invocation,
          Effect.gen(function* () {
            const started = Date.now();
            let delay = WAIT_POLL_MS;
            for (;;) {
              run.signal.throwIfAborted();
              // Keep the lease until native observation has settled even on cancellation.
              const snap = yield* Effect.uninterruptible(
                Effect.tryPromise({
                  try: () => snapshot(live, lease),
                  catch: (cause) => new Cause.UnknownError(cause),
                }),
              );
              run.signal.throwIfAborted();
              const result = done(snap, Date.now() - started);
              if (result !== undefined) return { result, snap, waitedMs: Date.now() - started, timedOut: false };
              if (Date.now() - started >= timeoutMs)
                return { result, snap, waitedMs: Date.now() - started, timedOut: true };
              yield* Effect.sleep(Math.min(delay, Math.max(0, timeoutMs - (Date.now() - started))));
              delay = Math.min(Math.round(delay * 1.5), WAIT_MAX_POLL_MS);
            }
          }),
          run.signal,
        );
      members.observe = async (input?: unknown) => {
        const params = parse<
          ElementQuery &
            ObserveLimits & {
              leaseId?: string;
              maxLabel?: number;
              inlineMaxBytes?: number;
              output?: 'inline' | 'file';
            }
        >(ObserveSchema, input, 'observe');
        const limits: ObserveLimits = {
          ...(params.maxElements === undefined ? {} : { maxElements: params.maxElements }),
          ...(params.maxDepth === undefined ? {} : { maxDepth: params.maxDepth }),
          ...(params.maxScanned === undefined ? {} : { maxScanned: params.maxScanned }),
        };
        const snap = await onLease(params.leaseId, (lease, live) => snapshot(live, lease, limits));
        const matched = hasQuery(params) ? matchElements(snap.elements, queryOf(params)) : snap.elements;
        const { maxLabel } = params;
        const result = {
          ...snap,
          elements: maxLabel === undefined ? matched : matched.map((element) => clipElement(element, maxLabel)),
        };
        const inlineBytes = new TextEncoder().encode(JSON.stringify(result)).length;
        const toFile =
          params.output === undefined
            ? params.inlineMaxBytes !== undefined && inlineBytes > params.inlineMaxBytes
            : params.output === 'file';
        if (!toFile) return result;
        const directory = await options.files.directory('snapshots');
        if (directory === undefined) {
          if (params.output === 'file')
            throw new IosError({
              code: 'IOS_UNSUPPORTED_HOST',
              reason: 'This host keeps no session artifacts to save snapshots in.',
            });
          return result;
        }
        const text = snapshotLines(result);
        const savedPath = `${directory}/${crypto.randomUUID()}.txt`;
        await options.files.writeText(savedPath, text);
        return {
          snapshotId: result.snapshotId,
          screen: result.screen,
          truncated: result.truncated,
          savedPath,
          lineCount: result.elements.length + 1,
          bytes: new TextEncoder().encode(text).length,
        };
      };
      members.tap = async (input: unknown) => {
        const params = parse<TargetInput & { leaseId?: string }>(TapSchema, input, 'tap');
        return onLease(params.leaseId, async (lease, live) => {
          const target = await pointOf(live, lease, params, 'tap');
          if (target === undefined)
            throw new IosError({
              code: 'IOS_INVALID_ARGUMENT',
              reason: 'ios.tap needs a ref, a label/role/id query or x and y.',
            });
          await (await helperOf(live, lease)).act(lease.udid, { kind: 'tap', ...target.point }, run.signal);
          return {
            ...target.point,
            ...(target.element === undefined ? {} : { ref: target.element.ref }),
            ...(target.element?.label === undefined ? {} : { label: target.element.label }),
          };
        });
      };
      members.type = async (input: unknown) => {
        const params = parse<TargetInput & { leaseId?: string; text: string; submit?: boolean }>(
          TypeTextSchema,
          input,
          'type',
        );
        const templated = hasInputTemplate(params.text);
        // Parse before touching the device or reading any credentials.
        const parts = templated ? parseInputTemplate(params.text) : undefined;
        await onLease(params.leaseId, async (lease, live) => {
          const type = async () => {
            const helper = await helperOf(live, lease);
            const target = await pointOf(live, lease, params, 'type');
            if (target !== undefined) await helper.act(lease.udid, { kind: 'tap', ...target.point }, run.signal);
            if (!parts) {
              await helper.act(
                lease.udid,
                { kind: 'type', text: params.submit ? `${params.text}\n` : params.text },
                run.signal,
              );
              return;
            }
            const profile = options.profile?.();
            if (!profile) throw new Error('Profile input is unavailable.');
            const selection = profile.readSelection();
            const generation = selection.generation;
            const signal = AbortSignal.any([run.signal, selection.signal]);
            signal.throwIfAborted();
            const usesSecret = parts.some((part) => part.kind === 'secret');
            let bundleId: string | undefined;
            if (usesSecret) {
              if (!helper.inputTarget || !live.suppressSensitiveCapture || !live.assertCaptureAllowed)
                throw new Error('Sensitive input protection is unavailable.');
              bundleId = (await helper.inputTarget(lease.udid, signal)).bundleId;
              // withLease also serializes pending live-view reads. Stop prior recordings before resolution.
              await live.suppressSensitiveCapture(lease.udid);
            }
            const text = await renderInputTemplate(parts, {
              readEnv: (name) => (Object.hasOwn(selection.env ?? {}, name) ? selection.env![name] : undefined),
              resolveSecret: (name) => profile.resolveInputSecret(name, { surface: 'ios', target: bundleId!, signal }),
              onResolved: () => undefined,
              signal,
            });
            signal.throwIfAborted();
            if (profile.readSelection().generation !== generation) throw new Error('The profile changed during input.');
            if (bundleId !== undefined && (await helper.inputTarget!(lease.udid, signal)).bundleId !== bundleId)
              throw new Error('The native input target changed.');
            await helper.act(
              lease.udid,
              {
                kind: 'type',
                text: params.submit ? `${text}\n` : text,
                ...(bundleId === undefined ? {} : { expectedBundleId: bundleId }),
              },
              signal,
            );
          };
          if (!templated) return type();
          try {
            await type();
          } catch {
            // Helper errors and upstream provider failures may include the supplied text.
            throw new IosError({ code: 'IOS_INVALID_ARGUMENT', reason: 'Profile template input failed.' });
          }
        });
      };
      members.swipe = async (input: unknown) => {
        const params = parse<
          TargetInput & {
            leaseId?: string;
            from?: Point;
            to?: Point;
            direction?: 'up' | 'down' | 'left' | 'right';
            durationMs?: number;
          }
        >(SwipeSchema, input, 'swipe');
        const durationMs = params.durationMs ?? SWIPE_DEFAULT_MS;
        await onLease(params.leaseId, async (lease, live) => {
          const helper = await helperOf(live, lease);
          if (params.from !== undefined || params.to !== undefined) {
            if (params.from === undefined || params.to === undefined || params.direction !== undefined) {
              throw new IosError({
                code: 'IOS_INVALID_ARGUMENT',
                reason: 'ios.swipe takes from and to together, or a direction.',
              });
            }
            await helper.act(lease.udid, { kind: 'swipe', from: params.from, to: params.to, durationMs }, run.signal);
            return;
          }
          if (params.direction === undefined)
            throw new IosError({
              code: 'IOS_INVALID_ARGUMENT',
              reason: 'ios.swipe needs from and to, or a direction.',
            });
          const snap = await snapshot(live, lease);
          const kind = targetKind(params, 'swipe');
          const area =
            kind === 'ref'
              ? resolveTarget(snap, { ref: params.ref as string }).frame
              : kind === 'query'
                ? resolveTarget(snap, { ...queryOf(params), ...(params.nth === undefined ? {} : { nth: params.nth }) })
                    .frame
                : { x: 0, y: 0, width: snap.screen.width, height: snap.screen.height };
          await helper.act(lease.udid, { kind: 'swipe', ...swipeLine(area, params.direction), durationMs }, run.signal);
        });
      };
      members.pressButton = async (input: unknown) => {
        const params = parse<{ leaseId?: string; button: string }>(PressButtonSchema, input, 'pressButton');
        await onLease(params.leaseId, async (lease, live) =>
          (await helperOf(live, lease)).act(lease.udid, { kind: 'button', button: params.button }, run.signal),
        );
      };
      members.waitFor = async (input: unknown) => {
        const params = parse<ElementQuery & { leaseId?: string; gone?: boolean; timeoutMs?: number }>(
          WaitForSchema,
          input,
          'waitFor',
        );
        if (!hasQuery(params))
          throw new IosError({ code: 'IOS_INVALID_ARGUMENT', reason: 'ios.waitFor needs a label, role or id.' });
        const timeoutMs = params.timeoutMs ?? WAIT_DEFAULT_MS;
        return onLease(params.leaseId, async (lease, live) => {
          const outcome = await poll<{ element?: IosElement }>(
            timeoutMs,
            (snap) => {
              const [first] = matchElements(snap.elements, queryOf(params));
              if (params.gone) return first === undefined ? {} : undefined;
              return first === undefined ? undefined : { element: first };
            },
            live,
            lease,
          );
          if (outcome.timedOut) {
            throw new IosError({
              code: 'IOS_NO_MATCH',
              reason: `${params.gone ? 'Still on screen' : 'Not on screen'} after ${String(timeoutMs)}ms: ${JSON.stringify(queryOf(params))}.`,
            });
          }
          return { ...outcome.result, waitedMs: outcome.waitedMs };
        });
      };
      members.settle = async (input?: unknown) => {
        const params = parse<{ leaseId?: string; timeoutMs?: number; quietMs?: number }>(SettleSchema, input, 'settle');
        const quietMs = params.quietMs ?? SETTLE_QUIET_MS;
        return onLease(params.leaseId, async (lease, live) => {
          let last: string | undefined;
          let stableSince = 0;
          const outcome = await poll<true>(
            params.timeoutMs ?? SETTLE_DEFAULT_MS,
            (snap, waitedMs) => {
              if (snap.snapshotId !== last) {
                last = snap.snapshotId;
                stableSince = waitedMs;
                return undefined;
              }
              return waitedMs - stableSince >= quietMs ? true : undefined;
            },
            live,
            lease,
          );
          return { settled: !outcome.timedOut, snapshotId: outcome.snap.snapshotId, waitedMs: outcome.waitedMs };
        });
      };
      members.devices = async () => pool().devices(options.owner);
      members.acquireDevice = async (input: unknown) => {
        const params = parse<{ udid: string; label?: string }>(AcquireDeviceSchema, input, 'acquireDevice');
        return acquireLease(run.signal, (signal) =>
          pool().acquireDevice(options.owner, params.udid, params.label, signal),
        );
      };
      return members;
    },
  };
}
