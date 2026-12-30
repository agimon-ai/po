import type { IosInvocation } from '../iosInvocation';
/** A resident child process spoken to in newline-delimited JSON. */
export interface LineProcess {
  write(line: string): void;
  onLine(listener: (line: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
  /** Stops the child and resolves only after its exit is observed. */
  kill(): Promise<void>;
}

export type SpawnLineProcess = (binary: string) => LineProcess;

export interface SimHelperOptions {
  readonly invocation: IosInvocation;
  readonly spawn: SpawnLineProcess;
  /** Resolves the helper binary; `rebuild` forces a fresh build after a protocol mismatch. */
  readonly binary: (rebuild: boolean) => Promise<string>;
  readonly deviceSet: string;
  /** The Xcode developer directory, for loading its private frameworks by absolute path. */
  readonly developerDir: () => Promise<string>;
  /** Optional host diagnostics. */
  readonly onNotice?: (message: string) => void;
  /** Test seams. */
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export interface HelperProbe {
  readonly protocolVersion: number;
  /** Capabilities this helper cannot provide on this Mac, such as private APIs Phase 0 has not confirmed. */
  readonly missing: readonly string[];
}

export interface HelperFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One on-screen element as the helper compacts it. Secure field values are never read. */
export interface HelperElement {
  /** Child indexes from the root, such as `0.3.1`. */
  readonly path: string;
  readonly role: string;
  readonly label?: string;
  readonly value?: string;
  readonly id?: string;
  readonly frame: HelperFrame;
  readonly enabled?: boolean;
  readonly focused?: boolean;
}

export interface HelperObservation {
  readonly screen: { readonly width: number; readonly height: number };
  readonly elements: readonly HelperElement[];
  readonly truncated: boolean;
}

/** Caller bounds on one observation; each is unlimited when absent. Depth counts emitted levels only. */
export interface ObserveLimits {
  readonly maxElements?: number;
  readonly maxDepth?: number;
  readonly maxScanned?: number;
}

export type HelperAction =
  | { readonly kind: 'tap'; readonly x: number; readonly y: number }
  | {
      readonly kind: 'swipe';
      readonly from: { readonly x: number; readonly y: number };
      readonly to: { readonly x: number; readonly y: number };
      readonly durationMs: number;
    }
  | { readonly kind: 'type'; readonly text: string; readonly expectedBundleId?: string }
  | { readonly kind: 'button'; readonly button: string };

/** The resident helper: one process per server, restarted on failure within a budget. */
export interface SimHelper {
  probe(signal?: AbortSignal): Promise<HelperProbe>;
  observe(udid: string, limits: ObserveLimits, signal?: AbortSignal): Promise<HelperObservation>;
  act(udid: string, action: HelperAction, signal?: AbortSignal): Promise<void>;
  /** Trusted native foreground app identity. Missing on older helpers, which cannot accept secrets. */
  inputTarget?(udid: string, signal?: AbortSignal): Promise<{ readonly bundleId: string }>;
  /** Clears cached handles after earlier requests finish, or waits for a stopped helper's exit. */
  forget(udid: string): Promise<void>;
  dispose(): Promise<void>;
}
