import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { promisify } from 'node:util';

import type { RegistryOsCapabilities } from '@agimon-ai/po-contract/registry';

const run = promisify(execFile);

function unavailable(cause?: unknown): never {
  throw Object.assign(new Error('Registry OS capability unavailable', { cause }), {
    code: 'PO_OS_CAPABILITY_UNAVAILABLE',
  });
}

function validPid(pid: number) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

// Read identity and leadership together so a stale group probe cannot authorize a signal.
async function inspect(pid: number) {
  if (!validPid(pid)) return unavailable();
  try {
    switch (process.platform) {
      case 'linux': {
        const [stat, boot] = await Promise.all([
          readFile('/proc/' + pid + '/stat', 'utf8'),
          readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
        ]);
        // comm can contain spaces and parentheses. Fields after it start at #3.
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const pgid = Number(fields[2]);
        if (!validPid(pgid) || !/^[0-9]+$/.test(fields[19] ?? '') || !boot.trim()) return unavailable();
        return { pgid, start: boot.trim() + ':' + fields[19] };
      }
      case 'darwin': {
        const { stdout } = await run('/bin/ps', ['-p', String(pid), '-o', 'pgid=,lstart='], {
          env: { LC_ALL: 'C', TZ: 'UTC' },
          timeout: 5000,
        });
        const match = /^([0-9]+) +(.+)$/.exec(stdout.trim());
        if (!match || !validPid(Number(match[1])) || !Number.isFinite(Date.parse(match[2]))) return unavailable();
        return { pgid: Number(match[1]), start: match[2] };
      }
      case 'win32': {
        const { stdout } = await run(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '(Get-Process -Id ' + pid + ' -ErrorAction Stop).StartTime.ToUniversalTime().Ticks',
          ],
          { windowsHide: true, timeout: 5000 },
        );
        if (!/^[0-9]+$/.test(stdout.trim())) return unavailable();
        return { pgid: null, start: stdout.trim() };
      }
      default:
        return unavailable();
    }
  } catch (cause) {
    // Missing tools, restricted procfs and access errors do not prove absence.
    if (process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32') {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null;
      }
    }
    return unavailable(cause);
  }
}

export function createRegistryOsCapabilities(): RegistryOsCapabilities {
  return {
    async processStartId(pid) {
      return (await inspect(pid))?.start ?? null;
    },
    async isAlive({ pid, processStartId }) {
      return (await inspect(pid))?.start === processStartId;
    },
    async processGroup(pid) {
      if (process.platform === 'win32') return unavailable();
      const info = await inspect(pid);
      if (!info) return null;
      if (info.pgid === null) return unavailable();
      return { pgid: info.pgid, isGroupLeader: info.pgid === pid };
    },
    async signal({ pid, processStartId }, signal, group = false) {
      if (!validPid(pid) || pid === 1 || !['SIGTERM', 'SIGKILL', 'SIGINT'].includes(signal)) return false;
      if (group && process.platform === 'win32') return unavailable();
      const info = await inspect(pid);
      if (!info || info.start !== processStartId || (group && info.pgid !== pid)) return false;
      try {
        return process.kill(group ? -pid : pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        return unavailable(error);
      }
    },
    async probePort(port) {
      return new Promise<boolean>((resolve, reject) => {
        const server = createServer();
        server.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
          else reject(error);
        });
        server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
      }).catch(unavailable);
    },
    async health(url, timeoutMs) {
      if (typeof fetch !== 'function') return unavailable();
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    },
  };
}
