// @scaffold-generated
import { Effect } from 'effect';
/**
 * Process Tree Utilities
 *
 * DESIGN PATTERNS:
 * - Pure functions for process tree operations
 * - Single responsibility per function
 *
 * CODING STANDARDS:
 * - Export individual functions, not classes
 * - Use descriptive function names with verbs
 * - Add JSDoc comments for complex logic
 * - Keep functions small and focused
 *
 * AVOID:
 * - Stateful logic (use services for state)
 *
 * PURPOSE:
 * On macOS, Chrome spawns multiple child helper processes (GPU, renderer, utility).
 * Killing only the parent PID leaves these children alive, causing the Chrome icon
 * to linger in the dock/tray. This utility recursively discovers and kills the
 * entire process tree.
 */
import { Context } from 'effect';

export interface ProcessExecFileOptions {
  readonly encoding?: 'utf-8';
  readonly timeout?: number;
}

export type ProcessExecFile = (
  file: string,
  args: readonly string[],
  options?: ProcessExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export class ProcessTreeExecFile extends Context.Service<ProcessTreeExecFile, ProcessExecFile>()(
  'browse/ProcessTreeExecFile',
) {}

let boundExecFile: ProcessExecFile | undefined;

/** Bind the host process-execution function used to inspect child process trees. */
export function bindProcessTreeExecFile(execFile: ProcessExecFile | undefined): void {
  boundExecFile = execFile;
}

async function readChildPidMap(execFile: ProcessExecFile): Promise<Map<number, number[]>> {
  const childPidMap = new Map<number, number[]>();
  const { stdout } = await execFile('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf-8', timeout: 3000 });

  for (const line of stdout.split('\n')) {
    const [pidText, parentPidText] = line.trim().split(/\s+/, 2);
    if (!pidText || !parentPidText) {
      continue;
    }

    const childPid = Number(pidText);
    const parentPid = Number(parentPidText);
    if (Number.isNaN(childPid) || Number.isNaN(parentPid)) {
      continue;
    }

    const siblings = childPidMap.get(parentPid);
    if (siblings) {
      siblings.push(childPid);
    } else {
      childPidMap.set(parentPid, [childPid]);
    }
  }

  return childPidMap;
}

/**
 * Get all descendant PIDs of a process (children, grandchildren, etc.).
 * Takes one async `ps` snapshot and walks it in memory, so the daemon's event
 * loop never blocks on per-process `pgrep` calls.
 * Returns PIDs in deepest-first order for bottom-up termination.
 */
export async function getDescendantPids(pid: number, execFile?: ProcessExecFile): Promise<number[]> {
  const run = execFile ?? boundExecFile;
  if (!run) {
    return [];
  }
  const childPidMap = await readChildPidMap(run);

  const descendants: number[] = [];
  const visit = (parentPid: number, seen: Set<number>): void => {
    for (const childPid of childPidMap.get(parentPid) ?? []) {
      if (seen.has(childPid)) continue;
      seen.add(childPid);
      // Recurse into grandchildren first (deepest-first order)
      visit(childPid, seen);
      descendants.push(childPid);
    }
  };
  visit(pid, new Set([pid]));
  return descendants;
}

function isMissingProcess(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH';
}

export type ProcessKillFn = (pid: number, signal?: string | number) => void;

/**
 * Check if a process is still running by sending signal 0.
 */
export function isProcessRunning(pid: number, kill?: ProcessKillFn): boolean {
  if (!kill) {
    return false;
  }
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    if (isMissingProcess(error)) return false;
    throw error;
  }
}

/**
 * Kill a process and all its descendants.
 *
 * 1. Discovers all child processes recursively
 * 2. Sends SIGTERM to children (deepest first) then parent
 * 3. Polls for up to `gracePeriodMs` for processes to exit
 * 4. Sends SIGKILL to any survivors
 */
export async function killProcessTree(
  pid: number,
  gracePeriodMs = 3000,
  execFile?: ProcessExecFile,
  kill?: ProcessKillFn,
): Promise<void> {
  if (!kill || !isProcessRunning(pid, kill)) {
    return;
  }

  // A failed snapshot must not prevent termination of the known parent.
  const failures: unknown[] = [];
  const descendants = await getDescendantPids(pid, execFile).catch((error: unknown) => {
    failures.push(error);
    return [];
  });
  const signal = (target: number, value: 0 | 'SIGTERM' | 'SIGKILL'): boolean => {
    try {
      kill(target, value);
      return true;
    } catch (error) {
      if (isMissingProcess(error)) return false;
      failures.push(error);
      // Keep failed graceful stops eligible for escalation after a successful probe.
      return value === 'SIGTERM';
    }
  };
  let pending = [...descendants, pid].filter((target) => signal(target, 'SIGTERM'));
  const deadline = Date.now() + gracePeriodMs;
  while (Date.now() < deadline && pending.length) {
    pending = pending.filter((target) => signal(target, 0));
    if (pending.length) await Effect.runPromise(Effect.sleep(100));
  }
  for (const target of pending) {
    if (signal(target, 0)) signal(target, 'SIGKILL');
  }
  if (failures.length) throw new AggregateError(failures, `Failed to clean up process tree ${pid}`);
}
