import type { GuestKernel, PolicyInfo, UnkernelModule, UnkernelRunnerConfig } from './type';

/** The guest's mount of the shelf, where its Po home expects host Artifacts. */
export const GUEST_SHELF = '/home/user/po-host-artifacts';
const TOKEN_DIRECTORY = '/run/po';
export const GUEST_TOKEN_FILE = `${TOKEN_DIRECTORY}/auth-token`;
const GUEST_NODE_VERSION = '24';
const GUEST_PREFIX = '/home/user/.local';
const INSTALL_TIMEOUT_MS = 30 * 60_000;
export const MAX_MEMORY_MIB = 2048;
const BLOCKED_RANGES = [/^127\./u, /^0\./u, /^10\.0\.2\.2$/u, /^169\.254\./u];

/** Refuses the guest's connections to the host's loopback, the gateway, link-local metadata and the host's own addresses. */
export function guestNetworkPolicy(hostAddresses: readonly string[]): (info: PolicyInfo) => boolean {
  const own = new Set(hostAddresses);
  return ({ host }) => !own.has(host) && !BLOCKED_RANGES.some((range) => range.test(host));
}

/** The runner config, or a thrown reason. Every path is absolute and the numbers are in range. */
export function parseRunnerConfig(value: unknown): UnkernelRunnerConfig {
  if (typeof value !== 'object' || value === null) throw new Error('The unkernel runner config is not an object.');
  const record = value as Record<string, unknown>;
  for (const key of ['workspaceId', 'root', 'sandboxDir', 'shelf', 'poVersion', 'dataDisk', 'cacheDir'])
    if (typeof record[key] !== 'string' || record[key] === '')
      throw new Error(`The unkernel runner config lacks ${key}.`);
  for (const key of ['root', 'sandboxDir', 'shelf', 'dataDisk', 'cacheDir'])
    if (!(record[key] as string).startsWith('/')) throw new Error(`The unkernel runner config ${key} is not absolute.`);
  for (const key of ['port', 'memoryMiB', 'cpus'])
    if (!Number.isInteger(record[key]) || (record[key] as number) < 1)
      throw new Error(`The unkernel runner config ${key} is not a positive integer.`);
  if ((record.port as number) > 65_535) throw new Error('The unkernel runner config port is out of range.');
  if ((record.memoryMiB as number) > MAX_MEMORY_MIB)
    throw new Error(`The unkernel runner config memoryMiB exceeds ${String(MAX_MEMORY_MIB)}.`);
  return record as unknown as UnkernelRunnerConfig;
}

/** Guest commands run through `sh` so the guest's own PATH (with the kw node shims and ~/.local/bin) applies. */
const GUEST_ENV = { KW_NODE_VERSION: GUEST_NODE_VERSION };

async function ensureCli(vm: GuestKernel, poVersion: string, log: (text: string) => void): Promise<void> {
  const current = await vm.exec('sh', ['-c', 'po-server --version 2>/dev/null || true'], { env: GUEST_ENV });
  if (current.stdout.trim().endsWith(poVersion)) return;
  log(`Installing @agimon-ai/po-cli@${poVersion} in the guest.\n`);
  const installed = await vm.exec(
    'sh',
    ['-c', `npm install --global --prefix ${GUEST_PREFIX} --no-audit --no-fund @agimon-ai/po-cli@${poVersion}`],
    { env: GUEST_ENV, timeout: INSTALL_TIMEOUT_MS },
  );
  if (installed.exitCode !== 0)
    throw new Error(
      `Installing the Po CLI in the guest failed: ${installed.stderr.trim().split('\n').slice(-3).join(' ')}`,
    );
}

/**
 * Boots the Debian guest, mounts the workspace, `P` and the shelf at their host paths and the token read-only at
 * `/run/po`, installs the exact CLI once (the data disk keeps it), starts `po-server --contained` as the guest user
 * and forwards host `127.0.0.1:<port>` to it over vsock. The guest reaches the internet, never the host.
 */
export async function runUnkernelGuest(options: {
  readonly unkernel: UnkernelModule;
  readonly config: UnkernelRunnerConfig;
  readonly token: string;
  readonly hostAddresses: readonly string[];
  readonly diskExists: (path: string) => Promise<boolean>;
  readonly forward: (
    port: number,
    connect: () => ReturnType<GuestKernel['connect']>,
  ) => Promise<{ close(): Promise<void> }>;
  readonly log: (text: string) => void;
}): Promise<{ readonly ended: Promise<unknown>; stop(): Promise<void> }> {
  const { unkernel, config, log } = options;
  const support = await unkernel.checkSupport();
  if (!support.ok) throw new Error(`This Node cannot run unkernel: ${support.problems.join('; ')}`);
  const kernel = await unkernel.loadKernelModule(unkernel.bundledKernelUrl, { smp: config.cpus > 1 });
  if (!(await options.diskExists(config.dataDisk))) {
    const template = unkernel.bundledBoot(kernel).datadisk;
    if (template === undefined) throw new Error('The unkernel kernel carries no data disk template.');
    await unkernel.createImageFromKwsparse(config.dataDisk, template);
  }
  const vm = await unkernel.createKernel({
    kernel,
    distro: await unkernel.fetchDistro('debian', { cacheDir: config.cacheDir }),
    memoryMiB: config.memoryMiB,
    cpus: config.cpus,
    disks: [await unkernel.openDisk(config.dataDisk)],
    net: unkernel.policyBackend(unkernel.directBackend(), guestNetworkPolicy(options.hostAddresses)),
    mounts: { [TOKEN_DIRECTORY]: { fs: { 'auth-token': options.token }, readOnly: true } },
  });
  const made = await vm.exec('mkdir', ['-p', config.root, config.sandboxDir, GUEST_SHELF], { user: 'root' });
  if (made.exitCode !== 0) throw new Error(`Preparing the guest mount points failed: ${made.stderr.trim()}`);
  await vm.mount(config.root, unkernel.nodeFs(config.root));
  await vm.mount(config.sandboxDir, unkernel.nodeFs(config.sandboxDir));
  await vm.mount(GUEST_SHELF, unkernel.nodeFs(config.shelf));
  await ensureCli(vm, config.poVersion, log);
  const server = await vm.spawn(
    'sh',
    [
      '-c',
      `exec po-server --contained --workspace-id "$0" --host 127.0.0.1 --web ${String(config.port)} --auth-token-file ${GUEST_TOKEN_FILE} --no-session`,
      config.workspaceId,
    ],
    {
      pty: false,
      cwd: config.root,
      env: {
        ...GUEST_ENV,
        PO_HOME: config.sandboxDir,
        PO_HOST_ARTIFACTS_DIR: GUEST_SHELF,
        PO_SANDBOX_NO_LOGSINK: '1',
      },
    },
  );
  const decoder = new TextDecoder();
  const drain = (stream: ReadableStream<Uint8Array>) =>
    stream.pipeTo(new WritableStream({ write: (bytes) => log(decoder.decode(bytes, { stream: true })) }));
  void drain(server.stdout).catch((error: unknown) => log(`Guest server stdout ended: ${String(error)}\n`));
  void drain(server.stderr).catch((error: unknown) => log(`Guest server stderr ended: ${String(error)}\n`));
  const forwarder = await options.forward(config.port, () => vm.connect(config.port));
  // ponytail: Wasm memory is never returned to OS; restart runner to reclaim, add idle restart later.
  return {
    ended: Promise.race([server.ended, vm.exited]),
    async stop() {
      await forwarder.close();
      await vm
        .exec('poweroff', [], { user: 'root' })
        .catch((error: unknown) => log(`Guest poweroff: ${String(error)}\n`));
    },
  };
}
