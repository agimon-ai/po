import type {
  RegistryOperation,
  RegistryRequest,
  RegistryResponse,
  RegistryOsCapabilities,
  RegistryPortLease,
  RegistryProcessLease,
  RegistryRuntimeLock,
} from '@agimon-ai/po-contract/registry';

/** Scoped by the repository, not by request data. Writes compare the previous fence, null means insert-only. */
export interface RegistryLeaseTransaction {
  getPort(key: { port: number } | { serviceKey: string } | { leaseId: string }): Promise<RegistryPortLease | null>;
  getProcess(key: { resourceKey: string } | { leaseId: string }): Promise<RegistryProcessLease | null>;
  getLock(lockKey: string): Promise<RegistryRuntimeLock | null>;
  listProcesses(): Promise<readonly RegistryProcessLease[]>;
  putPort(next: RegistryPortLease, previous: RegistryPortLease | null): Promise<boolean>;
  putProcess(next: RegistryProcessLease, previous: RegistryProcessLease | null): Promise<boolean>;
  putLock(next: RegistryRuntimeLock, previous: RegistryRuntimeLock | null): Promise<boolean>;
  deletePort(previous: RegistryPortLease): Promise<boolean>;
  deleteProcess(previous: RegistryProcessLease): Promise<boolean>;
  deleteLock(previous: RegistryRuntimeLock): Promise<boolean>;
  nextFence(lockKey: string): Promise<number>;
}
export interface RegistryLeaseStore {
  readonly authorityScope: string;
  transaction<T>(fn: (tx: RegistryLeaseTransaction) => Promise<T>): Promise<T>;
}
export type RegistryDispatch<Allowed extends RegistryOperation = RegistryOperation> = <O extends Allowed>(
  op: O,
  request: RegistryRequest<O>,
) => Promise<RegistryResponse<O>>;
export interface HostRegistriesOptions {
  store: RegistryLeaseStore;
  os: RegistryOsCapabilities;
  /** A verified PID alone is not proof the host launched the process. */
  ownsProcess?: (caller: string, lease: Readonly<RegistryProcessLease>) => Promise<boolean>;
  sessions?: RegistryDispatch<Extract<RegistryOperation, `session/${string}`>>;
  now?: () => number;
}
export interface LeaseRef {
  leaseId: string;
  generation: number;
}
export interface ScopedProcessLease extends LeaseRef {
  resourceKey: string;
  pid: number;
  processStartId: string;
  pgid: number | null;
  isGroupLeader: boolean;
  commandSummary: string;
  metadata?: Record<string, unknown>;
}
export interface ScopedPortClaim extends LeaseRef {
  port: number;
  expiresAt: number;
}
export interface ScopedHostRegistries {
  claimPort(input: { resourceKey: string; port: number; durable?: boolean }): Promise<ScopedPortClaim>;
  releasePort(input: LeaseRef): Promise<boolean>;
  registerProcess(input: {
    resourceKey: string;
    pid: number;
    processStartId?: string;
    commandSummary?: string;
    metadata?: Record<string, unknown>;
    durable?: boolean;
    portClaim?: LeaseRef;
  }): Promise<ScopedProcessLease>;
  listProcesses(): Promise<readonly ScopedProcessLease[]>;
  processStatus(input: LeaseRef): Promise<boolean>;
  releaseProcess(input: LeaseRef): Promise<boolean>;
  signalProcess(input: LeaseRef, signal: 'SIGTERM' | 'SIGKILL' | 'SIGINT', group?: boolean): Promise<boolean>;
}
export interface HostRegistries {
  /** Internal only: never project raw spawn observation to a package. */
  observeSpawn?(caller: string, context: Parameters<HostRegistries['forCaller']>[3], handle: unknown): void;
  dispatch: RegistryDispatch;
  forCaller(
    caller: string,
    active: () => boolean,
    own: (dispose: () => Promise<void>) => void,
    context: { level: 'host' | 'workspace' | 'session'; workspaceId?: string; sessionId?: string },
  ): ScopedHostRegistries;
}
