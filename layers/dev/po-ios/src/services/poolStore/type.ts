import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

export type PoolDatabase = ScopedPoDbNamespace;

/**
 * `creating` holds a placeholder row while `simctl create` runs; `unknown` marks a device whose transition was
 * cut short by a dead server and counts as booted until it is erased.
 */
export type DeviceState = 'creating' | 'shutdown' | 'booting' | 'booted' | 'shutting_down' | 'erasing' | 'unknown';

export interface DeviceRow {
  readonly udid: string;
  readonly name: string;
  readonly device_type: string;
  readonly runtime: string;
  readonly state: DeviceState;
  readonly dirty: number;
  readonly needs_erase: number;
  readonly claimed_by: string | null;
  readonly installed_json: string;
  readonly last_used_at: number;
  readonly created_at: number;
}

export interface LeaseRow {
  readonly lease_id: string;
  readonly udid: string;
  readonly owner_root: string;
  readonly server_id: string;
  readonly label: string | null;
  readonly acquired_at: number;
  readonly last_used_at: number;
  readonly kind: LeaseKind;
}

export type LeaseKind = 'simulator' | 'device';

export interface ServerRow {
  readonly server_id: string;
  readonly pid: number;
  readonly started_at: string;
  readonly heartbeat_at: number;
  readonly max_booted: number;
}

export interface DeviceSpecRow {
  readonly deviceType: string;
  readonly runtime: string;
}

export interface NewLease {
  readonly leaseId: string;
  readonly owner: string;
  readonly serverId: string;
  readonly label: string | null;
  readonly now: number;
}

export interface Settle {
  readonly state: DeviceState;
  readonly dirty: boolean;
  readonly needsErase: boolean;
  readonly installed?: readonly string[];
  readonly now: number;
}

/**
 * Pool state shared by every Po process through `po/db`. Each admission step is one statement, so the write
 * lock is held for microseconds and never across a simctl call.
 */
export interface PoolStore {
  /** Durable quarantine, including physical devices which have no ios_device row. */
  suppressCapture(udid: string): Promise<void>;
  isCaptureSuppressed(udid: string): Promise<boolean>;
  /** Only after a verified simulator erase; never app cleanup or phone release. */
  clearCaptureSuppression(udid: string): Promise<void>;
  registerServer(server: ServerRow): Promise<void>;
  heartbeat(serverId: string, now: number): Promise<void>;
  listServers(): Promise<ServerRow[]>;
  /** Drops a dead or stopping server's leases and waiters; its devices get erased before reuse. */
  reapServer(serverId: string): Promise<void>;

  listDevices(): Promise<DeviceRow[]>;
  getDevice(udid: string): Promise<DeviceRow | undefined>;
  bootedCount(): Promise<number>;
  effectiveCap(fallback: number): Promise<number>;
  claimCreate(input: {
    readonly placeholder: string;
    readonly name: string;
    readonly spec: DeviceSpecRow;
    readonly serverId: string;
    readonly cap: number;
    readonly maxDevices: number;
    readonly now: number;
  }): Promise<boolean>;
  adoptCreated(placeholder: string, udid: string): Promise<void>;
  claimBoot(input: {
    readonly spec: DeviceSpecRow;
    readonly serverId: string;
    readonly cap: number;
    readonly now: number;
  }): Promise<DeviceRow | undefined>;
  /** Marks a claimed, booted device ready and leases it in one transaction. */
  finishBoot(udid: string, lease: NewLease): Promise<LeaseRow>;
  claimEvict(serverId: string, now: number): Promise<string | undefined>;
  claimIdleShutdown(serverId: string, idleBefore: number, minBooted: number): Promise<string | undefined>;
  /** A dirty, unleased, unclaimed device, `udid` when given. */
  claimDirty(serverId: string, udid?: string): Promise<DeviceRow | undefined>;
  claimUnknown(serverId: string): Promise<DeviceRow | undefined>;
  settle(udid: string, settle: Settle): Promise<void>;
  /** Corrects an unclaimed device's state to what simctl reports, unless it changed since `row` was read. */
  syncState(row: DeviceRow, state: DeviceState): Promise<void>;
  deleteDevice(udid: string): Promise<void>;
  recordInstalled(udid: string, bundleId: string): Promise<void>;
  forgetInstalled(udid: string, bundleId: string): Promise<void>;

  leaseWarm(spec: DeviceSpecRow, lease: NewLease): Promise<LeaseRow | undefined>;
  getLease(leaseId: string): Promise<LeaseRow | undefined>;
  leasesOf(owner: string): Promise<LeaseRow[]>;
  allLeases(): Promise<LeaseRow[]>;
  touchLease(leaseId: string, now: number): Promise<void>;
  /** Deletes the lease and marks its device dirty in one transaction; resolves the device it held. */
  release(leaseId: string, needsErase: boolean, now: number): Promise<string | undefined>;

  /** Leases a physical device by hardware UDID; resolves undefined while someone else holds it. */
  leasePhone(udid: string, lease: NewLease): Promise<LeaseRow | undefined>;

  /** Takes the named lock until `expiresAt`; resolves false while another owner holds it unexpired. */
  acquireLock(name: string, owner: string, expiresAt: number, now: number): Promise<boolean>;
  releaseLock(name: string, owner: string): Promise<void>;

  enqueue(owner: string, serverId: string, expiresAt: number): Promise<number>;
  claimHead(ticket: number, now: number): Promise<boolean>;
  restoreWaitExpiry(ticket: number, expiresAt: number): Promise<void>;
  dequeue(ticket: number): Promise<void>;
  queueDepth(now: number): Promise<number>;
}
