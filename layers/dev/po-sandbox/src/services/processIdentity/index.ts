import type { ProcessIdentityDeps, ProcessInfo } from './type';

/** `ps -o lstart=` prints a fixed-width date such as `Mon Dec  9 10:00:00 2026`. */
const LSTART_WIDTH = 24;
const TCP_LISTEN = '0A';
const LOOPBACK_HEX = '0100007F';
const PROC_STARTTIME_FIELD = 22;

function pids(text: string): number[] {
  return text
    .split('\n')
    .map((line) => Number(line.trim().replace(/^p/u, '')))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** The start time and command line of `pid`, or undefined when it is gone. */
export async function inspectProcess(deps: ProcessIdentityDeps, pid: number): Promise<ProcessInfo | undefined> {
  const result = await deps.run(['ps', '-ww', '-o', 'lstart=,command=', '-p', String(pid)]).catch(() => undefined);
  const line = result?.exitCode === 0 ? result.stdout.split('\n').find((entry) => entry.trim() !== '') : undefined;
  if (line !== undefined && line.length > LSTART_WIDTH)
    return { startTime: line.slice(0, LSTART_WIDTH).trim(), command: line.slice(LSTART_WIDTH).trim() };
  if (deps.platform !== 'linux') return undefined;
  // A minimal Linux without procps: the kernel's own record.
  const stat = await deps.readText(`/proc/${String(pid)}/stat`);
  const cmdline = await deps.readText(`/proc/${String(pid)}/cmdline`);
  if (stat === undefined || cmdline === undefined) return undefined;
  // Fields after the parenthesised command name, which may itself hold spaces.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const startTime = fields[PROC_STARTTIME_FIELD - 3];
  if (startTime === undefined) return undefined;
  return { startTime, command: cmdline.split('\0').filter(Boolean).join(' ') };
}

/** Every live descendant of `leader`, the leader included. */
export async function descendants(deps: ProcessIdentityDeps, leader: number): Promise<number[]> {
  const result = await deps.run(['ps', '-axo', 'pid=,ppid=']);
  if (result.exitCode !== 0) throw new Error(`Listing processes failed: ${result.stderr.trim()}`);
  const children = new Map<number, number[]>();
  for (const line of result.stdout.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
    if (pid === undefined || ppid === undefined || !Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found = new Set<number>();
  const queue = [leader];
  while (queue.length > 0) {
    const pid = queue.pop() as number;
    if (found.has(pid)) continue;
    found.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  if (!result.stdout.split('\n').some((line) => Number(line.trim().split(/\s+/u)[0]) === leader)) found.delete(leader);
  return [...found];
}

/** The pids listening on `127.0.0.1:port`. */
export async function portListeners(
  deps: ProcessIdentityDeps,
  port: number,
  candidates: readonly number[],
): Promise<number[]> {
  if (deps.platform === 'darwin') {
    const result = await deps.run(['lsof', '-nP', `-iTCP@127.0.0.1:${String(port)}`, '-sTCP:LISTEN', '-Fp']);
    // lsof exits 1 when nothing matches.
    return result.exitCode === 0 ? pids(result.stdout) : [];
  }
  const table = await deps.readText('/proc/net/tcp');
  if (table === undefined) return [];
  const local = `${LOOPBACK_HEX}:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  const inodes = table
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/u))
    .filter((fields) => fields[1] === local && fields[3] === TCP_LISTEN)
    .map((fields) => fields[9])
    .filter((inode): inode is string => inode !== undefined && inode !== '0');
  if (inodes.length === 0 || candidates.length === 0) return [];
  const owners: number[] = [];
  for (const pid of candidates) {
    const result = await deps.run([
      'find',
      `/proc/${String(pid)}/fd`,
      '-maxdepth',
      '1',
      '(',
      ...inodes.flatMap((inode, index) => [...(index === 0 ? [] : ['-o']), '-lname', `socket:[${inode}]`]),
      ')',
      '-print',
    ]);
    if (result.stdout.trim() !== '') owners.push(pid);
  }
  return owners;
}

/**
 * True only when something listens on `127.0.0.1:port` and every listener is one of `owned`. The workspace token
 * is never sent before this holds: another process on shared loopback could otherwise take it.
 */
export async function verifyPortOwner(
  deps: ProcessIdentityDeps,
  port: number,
  owned: readonly number[],
): Promise<boolean> {
  const listeners = await portListeners(deps, port, owned);
  return listeners.length > 0 && listeners.every((pid) => owned.includes(pid));
}

/**
 * Every process that belongs to a macOS Seatbelt sandbox: the leader's descendants, any process carrying its
 * instance marker (detached `setsid` children leave the tree but keep their environment), and any process holding
 * a file under its sandbox or socket directory. The hub itself is never included. Pass no leader when the recorded
 * pid is no longer the sandbox's own: a reused pid and its children are someone else's.
 */
export async function findSandboxProcesses(
  deps: ProcessIdentityDeps,
  leader: number | undefined,
  instanceMarker: string,
  sandboxDir: string,
  socketDir?: string,
): Promise<number[]> {
  const found = new Set(leader === undefined ? [] : await descendants(deps, leader));
  const marked = await deps.run(['ps', 'eww', '-axo', 'pid=,command=']);
  if (marked.exitCode !== 0) throw new Error(`Listing processes failed: ${marked.stderr.trim()}`);
  const marker = `PO_SANDBOX_INSTANCE=${instanceMarker}`;
  for (const line of marked.stdout.split('\n')) {
    if (!line.split(/\s+/u).includes(marker)) continue;
    const pid = Number(line.trim().split(/\s+/u)[0]);
    if (Number.isInteger(pid) && pid > 0) found.add(pid);
  }
  for (const directory of socketDir === undefined ? [sandboxDir] : [sandboxDir, socketDir]) {
    const holders = await deps.run(['lsof', '-t', '+D', directory]);
    for (const pid of pids(holders.stdout)) found.add(pid);
  }
  found.delete(deps.hubPid);
  return [...found];
}
