import type { Effect } from 'effect';

import type { DevicePoolFailure } from '../../dataTypes/iosErrors';
import type { DeviceCtl, PhysicalDevice } from '../devicectl/type';
import type { DeviceRunner } from '../deviceRunner/type';
import type { IosInvocation } from '../iosInvocation';
import type { IosRecorder } from '../iosRecorder/type';
import type { LeaseKind, PoolStore } from '../poolStore/type';
import type { Simctl } from '../simctl/type';
import type { SimHelper } from '../simHelper/type';
import type { ProcessProbe } from '../simulatorHost/type';

export interface PoolConfig {
  readonly minBooted: number;
  readonly maxBooted: number;
  readonly maxDevices: number;
  readonly idleShutdownMinutes: number;
  readonly waitTimeoutSeconds: number;
  readonly deviceType?: string;
  readonly runtime?: string;
}

export interface DevicePoolOptions {
  readonly invocation: IosInvocation;
  readonly store: PoolStore;
  readonly simctl: Simctl;
  readonly probe: ProcessProbe;
  readonly config: PoolConfig;
  readonly serverId: string;
  /** Activation-time preference snapshot. Never revokes an existing lease. */
  readonly availability?: Readonly<Record<string, 'available' | 'excluded'>>;
  /** The resident accessibility helper; absent where it cannot run. */
  readonly helper?: SimHelper;
  /** Physical devices over devicectl; absent where it cannot run. */
  readonly devicectl?: DeviceCtl;
  /** Signed XCUITest runner, started on demand for an approved physical-device lease. */
  readonly deviceRunner?: DeviceRunner;
  /** Screen recording; a release stops the lease's recording first. */
  readonly recorder?: IosRecorder;
  readonly onNotice?: (message: string) => void;
  /** Test seams. */
  readonly now?: () => number;
  readonly pollMs?: number;
  readonly janitorMs?: number;
}

export interface IosLease {
  readonly leaseId: string;
  /** A pool simulator, or a physical device the person approved. */
  readonly kind: LeaseKind;
  readonly udid: string;
  readonly name: string;
  readonly label?: string;
  readonly acquiredAt: string;
}

export interface AcquireOptions {
  /** Take another device even when this owner already holds one. */
  readonly separate?: boolean;
  readonly label?: string;
  /** How long to queue for a device; 0 fails at once. Defaults to the configured wait. */
  readonly waitMs?: number;
  readonly signal?: AbortSignal;
}

export type ResetMode = 'apps' | 'erase';

export interface PoolDeviceStatus {
  readonly udid: string;
  readonly name: string;
  readonly state: string;
  /** Display names, such as `iPhone 16 Pro` and `iOS 18.5`. */
  readonly deviceType: string;
  readonly runtime: string;
  readonly dirty: boolean;
  readonly leased: boolean;
  /** Present only on the caller's own leases. */
  readonly leaseId?: string;
  readonly label?: string;
}

export interface PoolServerStatus {
  readonly pid: number;
  readonly self: boolean;
  readonly alive: boolean;
  readonly heartbeatAgeSeconds: number;
}

export interface PoolStatus {
  readonly supported: boolean;
  readonly deviceSet: string;
  readonly maxBooted: number;
  /** The strictest `maxBooted` among running Po servers; this is the cap in force. */
  readonly effectiveMaxBooted: number;
  readonly maxDevices: number;
  readonly booted: number;
  readonly queueDepth: number;
  readonly devices: readonly PoolDeviceStatus[];
  readonly servers: readonly PoolServerStatus[];
}

export interface PhysicalDeviceStatus extends PhysicalDevice {
  readonly leased: boolean;
  readonly availability: 'available' | 'excluded';
  /** Present only on the caller's own lease. */
  readonly leaseId?: string;
}

/** The machine-wide simulator pool, one per Po server, coordinated with other servers through `po/db`. */
export interface IosPool {
  readonly simctl: Simctl;
  readonly helper: SimHelper | undefined;
  readonly devicectl: DeviceCtl | undefined;
  readonly deviceRunner?: DeviceRunner;
  readonly recorder?: IosRecorder;
  /** Called while holding withLease, before secret resolution. Fences captures and stops prior recording. */
  suppressSensitiveCapture?(udid: string): Promise<void>;
  /** Throws for a device that received sensitive input. Also used by live-view readers. */
  assertCaptureAllowed?(udid: string): void | Promise<void>;
  start(): Promise<void>;
  status(owner?: string): Promise<PoolStatus>;
  acquire(owner: string, options?: AcquireOptions): Promise<IosLease>;
  /** Physical devices CoreDevice sees, with who holds them. */
  devices(owner?: string): Promise<PhysicalDeviceStatus[]>;
  /** Leases one reachable, paired physical device by hardware UDID; reconnects idle tunnels on demand. */
  acquireDevice(owner: string, udid: string, label?: string, signal?: AbortSignal): Promise<IosLease>;
  /** Resolves `leaseId`, or the owner's only lease, and marks it used. */
  resolveLease(owner: string, leaseId?: string): Promise<IosLease>;
  /** Serializes device work with release and revalidates the lease after waiting. */
  withLease<T>(owner: string, leaseId: string | undefined, work: (lease: IosLease) => Promise<T>): Promise<T>;
  leases(owner: string): Promise<IosLease[]>;
  release(owner: string, leaseId?: string, reset?: ResetMode): Promise<IosLease>;
  releaseAll(owner: string): Promise<void>;
  recordInstalled(udid: string, bundleId: string): Promise<void>;
  forgetInstalled(udid: string, bundleId: string): Promise<void>;
  /** One janitor pass: heartbeat, reap dead servers, reconcile, clean, idle shutdown. */
  tick(): Promise<void>;
  dispose(): Promise<void>;
}
/** Internal fast path. Older elected providers expose only the public Promise methods. */
export interface InventoryPool extends IosPool {
  inventory?(owner: string): Effect.Effect<{ status: PoolStatus; phones: PhysicalDeviceStatus[] }, DevicePoolFailure>;
}
