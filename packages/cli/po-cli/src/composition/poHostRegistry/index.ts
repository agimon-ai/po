import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost, path } from '../../bin/hostBootstrap';

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => path.resolve(base, target),
  });

const HOSTS_DIRECTORY = path.join('run', 'hosts');
const HOST_RECORD_PREFIX = 'po-server-';
/** Command lines of a Po host entry point. */
const PO_HOST_COMMAND = /po\/dist\/bin\/(serve|cli)\.mjs/u;
/** The web and server ports Po hosts listen on. */
const PO_HOST_PORTS = [7433, 7434, 7533, 7534] as const;
const PRIVATE_DIRECTORY_MODE = 0o700;

/** Records this host in the Po home's registry until the returned release runs. */
export async function registerPoHost(
  poHome: string,
  pid: number = cliHost.hostProcess.pid,
): Promise<() => Promise<void>> {
  const directory = path.join(poHome, HOSTS_DIRECTORY);
  await getFs().mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const file = path.join(directory, `${HOST_RECORD_PREFIX}${String(pid)}.json`);
  await getFs().writeFile(file, `${JSON.stringify({ pid, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  return () => getFs().rm(file, { force: true });
}

/** Pids of registered hosts; records of processes that are gone are ignored. */
async function registeredHostPids(poHome: string): Promise<Set<number>> {
  const directory = path.join(poHome, HOSTS_DIRECTORY);
  const pids = new Set<number>();
  const entries = (await getFs()
    .readdir(directory)
    .catch((error: Error & { code?: string }) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })) as string[];
  for (const name of entries) {
    const match = new RegExp(`^${HOST_RECORD_PREFIX}(\\d+)\\.json$`, 'u').exec(name);
    if (match?.[1]) pids.add(Number(match[1]));
  }
  return pids;
}

export interface HostScan {
  /** Every process's pid and command line. */
  processes(): readonly { pid: number; command: string }[];
  /** Pids listening on any of the ports. */
  listeners(ports: readonly number[]): readonly number[];
}

/** `ps` and `lsof`, as macOS and Linux provide them. A missing tool throws, so callers fail closed. */
export const systemHostScan: HostScan = {
  processes() {
    return cliHost.processControl
      .execFileSyncUtf8('ps', ['-axo', 'pid=,command='])
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(.*)$/u.exec(line))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => ({ pid: Number(match[1]), command: match[2]! }));
  },
  listeners(ports) {
    const args = ['-nP', '-sTCP:LISTEN', '-t', ...ports.map((port) => `-iTCP:${String(port)}`)];
    let output: string;
    try {
      output = cliHost.processControl.execFileSyncUtf8('lsof', args);
    } catch (error) {
      // lsof exits 1 when any one port has no listener, even when another port has one;
      // its output still lists the pids it found. Any other status is a real failure.
      const status = (error as { status?: number }).status;
      if (status !== 1) throw error;
      output = (error as { stdout?: string }).stdout ?? '';
    }
    return output
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  },
};

/**
 * One scan for Po hosts: `hosts` holds every process running a Po host entry and every
 * listener on a Po host port, registered or not; `live` holds every pid that exists.
 * A scan that cannot run throws.
 */
function scanPoHosts(scan: HostScan): { hosts: number[]; live: Set<number> } {
  const processes = scan.processes();
  return {
    hosts: [
      ...processes.filter((entry) => PO_HOST_COMMAND.test(entry.command)).map((entry) => entry.pid),
      ...scan.listeners(PO_HOST_PORTS),
    ],
    live: new Set(processes.map((entry) => entry.pid)),
  };
}

export type OtherPoHosts = { status: 'none' } | { status: 'running'; reason: string };

/**
 * Whether any Po host other than this process runs: matching Po host processes and port
 * listeners, plus registered hosts whose process still exists (a host run from source has
 * no `dist` entry to match). A scan that fails counts as running, so a caller acting on
 * "none" never acts on a guess.
 */
export async function otherPoHosts(
  poHome: string,
  scan: HostScan = systemHostScan,
  selfPid: number = cliHost.hostProcess.pid,
): Promise<OtherPoHosts> {
  let others: number[];
  try {
    const { hosts, live } = scanPoHosts(scan);
    others = [...hosts, ...[...(await registeredHostPids(poHome))].filter((pid) => live.has(pid))].filter(
      (pid) => pid !== selfPid,
    );
  } catch (error) {
    return { status: 'running', reason: `host scan failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  return others.length === 0
    ? { status: 'none' }
    : { status: 'running', reason: `other Po processes run: ${[...new Set(others)].join(', ')}` };
}
