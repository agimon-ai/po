/** What the hub writes for one unkernel runner; read once at runner start. */
export interface UnkernelRunnerConfig {
  readonly workspaceId: string;
  /** Host real paths, mounted at the same paths in the guest. */
  readonly root: string;
  readonly sandboxDir: string;
  readonly shelf: string;
  /** The guest server's port, forwarded from the same host loopback port. */
  readonly port: number;
  /** The exact Po CLI the guest installs. */
  readonly poVersion: string;
  /** The per-workspace data disk that keeps the guest's root changes (the installed CLI) across boots. */
  readonly dataDisk: string;
  readonly memoryMiB: number;
  readonly cpus: number;
  /** Where the distro and kernel caches live (writable to the runner). */
  readonly cacheDir: string;
}

export interface GuestExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export interface GuestProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly ended: Promise<unknown>;
}

/** The part of an unkernel `KernelInstance` the runner uses. */
export interface GuestKernel {
  exec(
    file: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; user?: string; timeout?: number; cwd?: string },
  ): Promise<GuestExecResult>;
  spawn(
    file: string,
    args: readonly string[],
    options: { pty: false; env?: Record<string, string>; cwd?: string },
  ): Promise<GuestProcess>;
  mount(path: string, fs: unknown, options?: { readOnly?: boolean }): Promise<unknown>;
  connect(port: number): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }>;
  readonly exited: Promise<unknown>;
}

export interface PolicyInfo {
  readonly transport: 'tcp' | 'udp';
  readonly host: string;
  readonly port: number;
}

/** The part of `unkernel/node` the runner uses, so it never needs the optional package at build time. */
export interface UnkernelModule {
  checkSupport(): Promise<{ ok: boolean; problems: string[] }>;
  fetchDistro(name: string, options?: { cacheDir?: string }): Promise<string>;
  readonly bundledKernelUrl: URL;
  loadKernelModule(source: URL, options?: { smp?: boolean }): Promise<unknown>;
  bundledBoot(module: unknown): { datadisk?: Uint8Array };
  createImageFromKwsparse(path: string, bytes: Uint8Array): Promise<unknown>;
  openDisk(path: string): Promise<unknown>;
  directBackend(): unknown;
  policyBackend(inner: unknown, policy: (info: PolicyInfo) => boolean): unknown;
  nodeFs(dir: string): unknown;
  createKernel(options: Record<string, unknown>): Promise<GuestKernel>;
}
