export interface BundlerChildProcess {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly connected: boolean;
  readonly channel?: { ref(): void; unref(): void } | null;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'message', listener: (message: unknown) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
  once(event: 'disconnect', listener: () => void): this;
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  disconnect(): void;
  kill(signal?: string | number): boolean;
  ref(): void;
  unref(): void;
}

export type BundlerChildLauncher = (entry: URL) => BundlerChildProcess;

/** Host composition passes an explicit launcher backed by its admitted runtime environment. */
export function createBundlerChildLauncher(
  _environment: Readonly<Record<string, string | undefined>>,
  launcher?: BundlerChildLauncher,
): BundlerChildLauncher {
  if (!launcher) {
    throw new Error(
      'createBundlerChildLauncher requires an injected launcher (use createNodeBundlerChildLauncher in Node CLI entrypoints).',
    );
  }
  return launcher;
}

/** Placeholder default that fails explicitly when no host launcher is injected. */
export const launchBundlerChild: BundlerChildLauncher = () => {
  throw new Error(
    'ChildBundlerService requires an injected BundlerChildLauncher (use createNodeBundlerChildLauncher in Node CLI entrypoints).',
  );
};
