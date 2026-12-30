import type { RecoveryAction, StartupScreen } from '../startupPage/type';

/** The crashes this computer remembers between launches. */
export interface CrashRecord {
  /** Adds one crash. Resolves true once Po has crashed too often in a row. */
  record(): Promise<boolean>;
  clear(): Promise<void>;
}

export interface StartupRecoveryHost {
  /** Aborted by Quit: nothing is shown or started after that. */
  signal: AbortSignal;
  /** Starts both processes and opens the cockpit. Rejects after stopping whatever it had started. */
  launch(options: { safeMode: boolean; onServerReady: () => void }): Promise<void>;
  /** Stops a hub that can no longer serve the cockpit. */
  stop(): Promise<void>;
  show(screen: StartupScreen): void;
  openLog(): void;
  crashes: CrashRecord;
  onNotice(message: string): void;
}

export interface StartupRecovery {
  start(): Promise<void>;
  /** Runs an action only while the shown screen offers it. */
  act(action: RecoveryAction): void;
  /** One of the running processes will not be restarted again. */
  hubDegraded(): void;
  /** The attempt in progress, which Quit waits for. */
  running(): Promise<void> | undefined;
}
