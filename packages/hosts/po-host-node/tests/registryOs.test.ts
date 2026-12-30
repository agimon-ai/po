import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

import { describe, expect, it, vi } from 'vitest';

import { createRegistryOsCapabilities } from '../src/services/registryOs';

const os = createRegistryOsCapabilities();

describe('registry OS probes', () => {
  it('rejects unsafe signal targets without probing them', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      for (const pid of [-2, 0, 1, 1.5, 2 ** 32 + 1]) {
        expect(await os.signal({ pid, processStartId: 'fake' }, 'SIGTERM', true)).toBe(false);
      }
      expect(kill).not.toHaveBeenCalled();
      await expect(os.processStartId(0)).rejects.toMatchObject({ code: 'PO_OS_CAPABILITY_UNAVAILABLE' });
    } finally {
      kill.mockRestore();
    }
  });

  it.each([false, true])(
    'checks identity and group before signalling (detached=%s)',
    async (detached) => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached, stdio: 'ignore' });
      const exited = once(child, 'exit');
      const pid = child.pid!;
      try {
        const processStartId = await os.processStartId(pid);
        if (!processStartId) throw new Error('missing child identity');
        const identity = { pid, processStartId };
        const stale = { pid, processStartId: processStartId + '-old' };
        expect(await os.isAlive(identity)).toBe(true);
        expect(await os.isAlive(stale)).toBe(false);
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        try {
          expect(await os.signal(stale, 'SIGTERM')).toBe(false);
          if (process.platform === 'win32') {
            await expect(os.signal(identity, 'SIGTERM', true)).rejects.toMatchObject({
              code: 'PO_OS_CAPABILITY_UNAVAILABLE',
            });
          } else {
            expect(await os.processGroup(pid)).toMatchObject({ isGroupLeader: detached });
            expect(await os.signal(stale, 'SIGTERM', true)).toBe(false);
            expect(kill).not.toHaveBeenCalled();
            expect(await os.signal(identity, 'SIGTERM', true)).toBe(detached);
            if (detached) expect(kill).toHaveBeenCalledWith(-pid, 'SIGTERM');
            else expect(kill).not.toHaveBeenCalled();
          }
        } finally {
          kill.mockRestore();
        }
        expect(await os.signal(identity, 'SIGTERM')).toBe(true);
        await exited;
        expect(await os.processStartId(pid)).toBeNull();
        expect(await os.signal(identity, 'SIGTERM')).toBe(false);
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
    },
    20000,
  );

  it('checks loopback availability and bounded HTTP health', async () => {
    const server = createServer((req, res) => {
      if (req.url !== '/hang') res.writeHead(req.url === '/' ? 204 : 503).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const url = 'http://127.0.0.1:' + address.port;
    try {
      expect(await os.probePort(address.port)).toBe(false);
      expect(await os.health(url, 1000)).toBe(true);
      expect(await os.health(url + '/bad', 1000)).toBe(false);
      expect(await os.health(url + '/hang', 50)).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    expect(await os.probePort(address.port)).toBe(true);
    expect(await os.probePort(address.port)).toBe(true);
  });
});
