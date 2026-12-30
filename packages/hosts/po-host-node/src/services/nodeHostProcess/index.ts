import { execFile, execFileSync } from 'node:child_process';
import { chmod, stat } from 'node:fs/promises';
import os from 'node:os';
import process from 'node:process';
import { promisify } from 'node:util';

import type { PoHostProcessService } from '@agimon-ai/po-contract';

const execute = promisify(execFile);

/** CLI-only UTF-8 command capture. No shell or streaming API. */
export const runExecutable = (
  file: string,
  args: readonly string[],
  {
    cwd,
    env,
    timeout = 0,
    maxBuffer = 1024 * 1024,
    windowsHide = false,
  }: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeout?: number;
    maxBuffer?: number;
    windowsHide?: boolean;
    encoding?: 'utf8';
  },
) => execute(file, args, { cwd, env, timeout, maxBuffer, windowsHide, encoding: 'utf8', shell: false });

export const nodeHostProcess: PoHostProcessService = {
  pid: process.pid,
  get ppid() {
    return process.ppid;
  },
  cwd: () => process.cwd(),
  platform: process.platform,
  arch: process.arch,
  execPath: process.execPath,
  execArgv: Object.freeze([...process.execArgv]),
  versions: process.versions,
  getuid: process.getuid,
  hostname: os.hostname,
  signalNumber: (signal) => (os.constants.signals as Readonly<Record<string, number | undefined>>)[signal],
  cpusCount: () => os.cpus().length,
  systemResources() {
    let cpuTotalMs = 0;
    let cpuIdleMs = 0;
    for (const { times } of os.cpus()) {
      cpuTotalMs += times.user + times.nice + times.sys + times.irq + times.idle;
      cpuIdleMs += times.idle;
    }
    const physical = os.totalmem();
    const totalMemoryBytes = Math.min(physical, process.constrainedMemory() || physical);
    return {
      cpuTotalMs,
      cpuIdleMs,
      parallelism: os.availableParallelism(),
      totalMemoryBytes,
      // Unlike free pages, available memory includes reclaimable cache on supported hosts.
      availableMemoryBytes: Math.min(totalMemoryBytes, process.availableMemory()),
    };
  },
  networkInterfaces: os.networkInterfaces,
  isProcessAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      return process.kill(pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  kill: (pid, signal) => process.kill(pid, signal),
  onSignal(signal, callback) {
    process.on(signal, callback);
    return () => {
      process.off(signal, callback);
    };
  },
  onDisconnect(callback) {
    process.on('disconnect', callback);
    return () => {
      process.off('disconnect', callback);
    };
  },
  onExit(callback) {
    process.on('exit', callback);
    return () => {
      process.off('exit', callback);
    };
  },
  setFileMode: chmod,
  fileMode: async (path) => (await stat(path)).mode & 0o7777,
  execFileSync: (file, args, options) =>
    execFileSync(file, [...args], {
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      encoding: 'utf-8',
      ...(options?.stdio !== undefined ? { stdio: [...options.stdio] } : {}),
    }),
};
