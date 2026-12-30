import type { BrokerLockOwnership } from '@agimon-ai/po-host-node';

/** Where the staged presentation and headless payloads live and how they should be started. */
export interface HubLaunchPlan {
  /** Absolute path to the staged po-web presentation entry. */
  entry: string;
  /** Absolute path to the staged po-server headless entry. */
  headlessEntry: string;
  /** Loopback host the presentation binds and the window loads. */
  host: string;
  /** Port the presentation binds. */
  port: number;
  /** Port the headless process binds for its HTTP and WebSocket protocol. */
  headlessPort: number;
  /** Starts po-server without optional packages, on every restart until this hub stops. */
  safeMode?: boolean;
  /** File read by po-server for its attach credential. */
  tokenFile: string;
  /** Credential forwarded by po-web to the headless process. */
  token: string;
  /** Per-launch key the presentation requires on every Po Cloud proxy request; absent disables Po Cloud. */
  cloudKey?: string;
  /** Validated, filtered child environment shared across restarts. */
  environment: NodeJS.ProcessEnv;
  executable: string;
  orgLibraryDir: string;
  /**
   * Working directory for the child processes.
   *
   * Set deliberately rather than inherited: Po prefers a Po pinned by
   * the repository it is standing in, so a cockpit that happened to be launched
   * from inside a checkout would silently run that checkout's agent instead of
   * the one this app ships.
   */
  cwd: string;
}

/** The pair of processes this app is responsible for. */
export interface RunningHub {
  url: string;
  owned: boolean;
  /** Account lifecycle invalidation over the inherited child channel, never renderer IPC. */
  accountChanged?: () => void;
  /** Probes both processes now instead of at the next interval, such as after the computer wakes. */
  recheck: () => void;
  stop: () => Promise<void>;
}

export type HubChildName = 'headless' | 'presentation';

export type HubChildState = 'Starting' | 'Healthy' | 'Suspect' | 'Restarting' | 'Degraded';

/** One state change of a supervised child. `Degraded` is final: the child is not restarted again. */
export interface HubChildStatus {
  child: HubChildName;
  state: HubChildState;
  /** Counts the processes started for this child, from 1. */
  generation: number;
  reason?: string;
}

/** Health probing of the running children and where their state changes are reported. */
export interface HubSupervision {
  onState?: (status: HubChildStatus) => void;
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  /** Consecutive missed probes after which a child counts as hung and is restarted. */
  missedProbeLimit?: number;
}

/** The org library broker lock, bound by the entrypoint so this adapter never loads the host driver. */
export interface BrokerLocks {
  /** Resolves undefined while another live process holds the lock. */
  acquire(directory: string): Promise<BrokerLockOwnership | undefined>;
  /** Resolves false when the lock was already released or taken over. */
  release(directory: string, lock: BrokerLockOwnership): Promise<boolean>;
}
