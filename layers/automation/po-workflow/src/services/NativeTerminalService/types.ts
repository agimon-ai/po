/**
 * NativeTerminalService types.
 *
 * The public service name is retained for compatibility. RMUX now owns the
 * pseudo terminal and screen state instead of an in-process native addon.
 */

export interface NativeTerminalSpawnInput {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  runKey: string;
}

export type RmuxCommandArgument = string | number | bigint | { readonly check?: boolean };

export interface RmuxTerminalPane {
  captureText(): Promise<string>;
  sendText(text: string): Promise<unknown>;
  resize(options: { width: number; height: number }): Promise<unknown>;
}

export interface RmuxTerminalSession {
  pane(windowIndex?: number, paneIndex?: number): RmuxTerminalPane;
  kill(): Promise<unknown>;
}

export interface RmuxTerminalClient {
  capabilities(): Promise<unknown>;
  listSessions(): Promise<Array<{ session_name?: unknown }>>;
  cmd(...args: RmuxCommandArgument[]): Promise<{ stdout: string }>;
  session(name: string): RmuxTerminalSession;
}

export type RmuxClientFactory = () => Promise<RmuxTerminalClient | undefined>;

export interface NativeTerminalDependencies {
  createClient?: RmuxClientFactory;
}

export interface NativeTerminalViewer {
  /** The run's current screen, one string per row. */
  snapshot(): Promise<string[]>;
  /** Match the run's RMUX pane to the space available. */
  resize(columns: number, rows: number): Promise<void>;
  /** Forward keystrokes to the run. */
  write(data: string): Promise<void>;
  detach(): void;
}

export interface WorkflowNativeTerminal {
  available(): Promise<boolean>;
  spawn(input: NativeTerminalSpawnInput): Promise<{ pid: number }>;
  isHosted(runKey: string): boolean;
  exitOf(runKey: string): { exited: boolean; exitCode?: number } | undefined;
  ended(runKey: string): Promise<number>;
  viewerCount(runKey: string): number;
  attach(runKey: string, columns: number, rows: number): Promise<NativeTerminalViewer>;
  kill(runKey: string): Promise<void>;
  killRunPanes(runId: string | undefined, paneRefs: readonly string[]): Promise<void>;
  disposeAll(): Promise<void>;
}
