import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OAuthCallbackServer, type OAuthCallbackServerOptions } from '../../src/auth';
import { createNodeProxyHost } from '../../src/bin/nodeHost';

const host = createNodeProxyHost();

/**
 * Loopback redirect listener.
 *
 * The state check here is the CSRF boundary for the whole OAuth flow, so unknown and
 * replayed states must never resolve a pending authorization.
 */
describe('OAuthCallbackServer', () => {
  let server: OAuthCallbackServer;

  beforeEach(() => {
    server = new OAuthCallbackServer({ host });
  });

  afterEach(async () => {
    await server.close();
  });

  async function callback(port: number, query: string): Promise<number> {
    const response = await fetch(`http://127.0.0.1:${port}/callback?${query}`);
    return response.status;
  }

  it('binds an ephemeral port when asked for 0', async () => {
    const port = await server.listen(0);

    expect(port).toBeGreaterThan(0);
    expect(server.getPort()).toBe(port);
  });

  it('reuses the existing listener on repeated listen calls', async () => {
    const first = await server.listen(0);
    const second = await server.listen(0);

    expect(second).toBe(first);
  });

  it('resolves the pending authorization for a matching state', async () => {
    const port = await server.listen(0);
    const pending = server.waitForCallback('state-1');

    await callback(port, 'state=state-1&code=auth-code-1');

    await expect(pending).resolves.toEqual({ code: 'auth-code-1', state: 'state-1' });
  });

  it('preserves the authorization response issuer for SDK RFC 9207 validation', async () => {
    const port = await server.listen(0);
    const pending = server.waitForCallback('state-1');
    expect(await callback(port, 'state=state-1&code=auth-code-1&iss=https%3A%2F%2Fissuer.example.test')).toBe(200);
    await expect(pending).resolves.toEqual({
      code: 'auth-code-1',
      state: 'state-1',
      iss: 'https://issuer.example.test',
    });
  });

  it('rejects a callback whose state was never reserved', async () => {
    const port = await server.listen(0);

    expect(await callback(port, 'state=unknown&code=abc')).toBe(400);
  });

  it('does not resolve a second time for a replayed state', async () => {
    const port = await server.listen(0);
    const pending = server.waitForCallback('state-1');
    await callback(port, 'state=state-1&code=auth-code-1');
    await pending;

    // The reservation is consumed, so a replay is indistinguishable from an unknown state.
    expect(await callback(port, 'state=state-1&code=auth-code-1')).toBe(400);
  });

  it('rejects the pending authorization when the server returns an error', async () => {
    const port = await server.listen(0);
    const pending = server.waitForCallback('state-1');
    // Attach the handler before triggering: the request below settles `pending`
    // synchronously, so asserting afterwards leaves the rejection unhandled.
    const rejected = expect(pending).rejects.toThrow('access_denied');

    await callback(port, 'state=state-1&error=access_denied');

    await rejected;
  });

  it('rejects when the redirect carries no code', async () => {
    const port = await server.listen(0);
    const pending = server.waitForCallback('state-1');
    const rejected = expect(pending).rejects.toThrow('did not include a code');

    await callback(port, 'state=state-1');

    await rejected;
  });

  it('times out a pending authorization', async () => {
    await server.listen(0);

    await expect(server.waitForCallback('state-1', 20)).rejects.toThrow('Timed out');
  });

  it('refuses a duplicate reservation for the same state', async () => {
    await server.listen(0);
    const first = server.waitForCallback('state-1', 50);

    await expect(server.waitForCallback('state-1')).rejects.toThrow('already pending');

    await expect(first).rejects.toThrow('Timed out');
  });

  it('404s a request to an unexpected path', async () => {
    const port = await server.listen(0);

    const response = await fetch(`http://127.0.0.1:${port}/not-the-callback`);

    expect(response.status).toBe(404);
  });

  it('refuses to rebind to a different fixed port while an authorization is pending', async () => {
    const port = await server.listen(0);
    const pending = server.waitForCallback('state-1', 50);

    await expect(server.listen(port + 1)).rejects.toThrow('cannot rebind');

    await expect(pending).rejects.toThrow('Timed out');
  });

  it('rejects everything still pending when closed', async () => {
    await server.listen(0);
    const pending = server.waitForCallback('state-1');

    await server.close();

    await expect(pending).rejects.toThrow('shut down');
  });

  /**
   * A listener that outlives its flow holds a frequently pre-registered port for the
   * life of the process, so a second host authorizing anything dies on EADDRINUSE.
   */
  describe('releasing a fixed port once no flow needs it', () => {
    /** A port nothing else on the machine is expected to want. */
    async function freePort(): Promise<number> {
      const probe = new OAuthCallbackServer({ host });
      const port = await probe.listen(0);
      await probe.close();
      return port;
    }

    it('gives the port up after an authorization completes', async () => {
      const port = await freePort();
      await server.listen(port);
      const pending = server.waitForCallback('state-1');

      await callback(port, 'state=state-1&code=auth-code-1');
      await pending;

      // Settling the flow starts the release rather than completing it, so the socket
      // goes a turn after the promise the caller awaited.
      await vi.waitFor(() => {
        expect(server.getPort()).toBeUndefined();
      });
    });

    it('lets another listener take the port afterwards', async () => {
      const port = await freePort();
      await server.listen(port);
      const pending = server.waitForCallback('state-1');
      await callback(port, 'state=state-1&code=auth-code-1');
      await pending;
      // Binding before the release lands would fail on EADDRINUSE for timing reasons
      // rather than the behaviour under test.
      await vi.waitFor(() => {
        expect(server.getPort()).toBeUndefined();
      });

      const second = new OAuthCallbackServer({ host });
      await expect(second.listen(port)).resolves.toBe(port);
      await second.close();
    });

    it('gives the port up when a flow is abandoned', async () => {
      const port = await freePort();
      await server.listen(port);

      await expect(server.waitForCallback('state-1', 20)).rejects.toThrow('Timed out');

      // Releasing checks for peers waiting on this listener before it drops the
      // socket, so the port comes back a turn after the flow settles rather than
      // in the same one.
      await vi.waitFor(() => {
        expect(server.getPort()).toBeUndefined();
      });
    });

    it('holds the port while another authorization is still pending', async () => {
      const port = await freePort();
      await server.listen(port);
      const first = server.waitForCallback('state-1');
      const second = server.waitForCallback('state-2', 50);

      await callback(port, 'state=state-1&code=auth-code-1');
      await first;

      expect(server.getPort()).toBe(port);
      await expect(second).rejects.toThrow('Timed out');
    });

    it('rebinds the same port on the next flow', async () => {
      const port = await freePort();
      await server.listen(port);
      const pending = server.waitForCallback('state-1');
      await callback(port, 'state=state-1&code=auth-code-1');
      await pending;

      await expect(server.listen(port)).resolves.toBe(port);
    });

    // A caller that asked for 0 has no configured port to rebuild its redirect URI
    // from and reads it back off the live listener, so closing would move it.
    it('keeps an OS-assigned port bound', async () => {
      const port = await server.listen(0);
      const pending = server.waitForCallback('state-1');

      await callback(port, 'state=state-1&code=auth-code-1');
      await pending;

      expect(server.getPort()).toBe(port);
    });
  });

  /**
   * Every process in a workspace derives the same callback port, so a second one
   * binding it is the normal case rather than an error. Failing there is what left
   * concurrent agents unable to authorize at all.
   */
  describe('sharing a contended port', () => {
    /** A port nothing else on the machine is expected to want. */
    async function freePort(): Promise<number> {
      const probe = new OAuthCallbackServer({ host });
      const port = await probe.listen(0);
      await probe.close();
      return port;
    }

    let rendezvousDir: string;
    let peers: OAuthCallbackServer[];

    function peer(overrides: Partial<OAuthCallbackServerOptions> = {}): OAuthCallbackServer {
      const instance = new OAuthCallbackServer({
        root: rendezvousDir,
        pollIntervalMs: 10,
        bindWaitMs: 300,
        host,
        ...overrides,
      });
      peers.push(instance);
      return instance;
    }

    beforeEach(async () => {
      rendezvousDir = await mkdtemp(join(tmpdir(), 'mcp-proxy-callbacks-'));
      peers = [];
    });

    afterEach(async () => {
      await Promise.all(peers.map((instance) => instance.close()));
      await rm(rendezvousDir, { recursive: true, force: true });
    });

    it('shares one socket between concurrent listen calls for the same port', async () => {
      const port = await freePort();
      const host = peer();

      const [first, second] = await Promise.all([host.listen(port), host.listen(port)]);

      expect(first).toBe(port);
      expect(second).toBe(port);
      expect(host.getPort()).toBe(port);
    });

    it('retries a rejected bind rather than failing every later flow', async () => {
      const port = await freePort();
      const squatter = createServer();
      await new Promise<void>((resolve) => squatter.listen(port, '127.0.0.1', resolve));
      const waiting = peer();

      // Nothing published `host.json`, so this holder cannot forward callbacks.
      await expect(waiting.listen(port)).rejects.toThrow('cannot forward callbacks');

      await new Promise<void>((resolve) => squatter.close(() => resolve()));
      // The memo from the failed attempt must not poison the retry.
      await expect(waiting.listen(port)).resolves.toBe(port);
    });

    it('logs a sanitized diagnostic when a prior in-flight listen fails while rebinding', async () => {
      const busyPort = await freePort();
      const targetPort = await freePort();
      const squatter = createServer();
      await new Promise<void>((resolve) => squatter.listen(busyPort, '127.0.0.1', resolve));

      const debug = vi.fn();
      const logger = {
        trace: vi.fn(),
        debug,
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const server = peer({ bindWaitMs: 60, logger });

      const first = server.listen(busyPort).catch(() => undefined);
      const second = server.listen(targetPort);

      try {
        await expect(second).resolves.toBe(targetPort);
        await first;
        expect(debug).toHaveBeenCalledWith(
          'Previous OAuth callback listen failed while waiting to rebind.',
          expect.objectContaining({
            previousPort: busyPort,
            requestedPort: targetPort,
            error: expect.stringContaining(`OAuth callback port ${busyPort}`),
          }),
        );
      } finally {
        await new Promise<void>((resolve) => squatter.close(() => resolve()));
      }
    });

    it('refuses to guest for a holder that is not a callback server', async () => {
      const port = await freePort();
      const squatter = createServer();
      await new Promise<void>((resolve) => squatter.listen(port, '127.0.0.1', resolve));
      const waiting = peer();

      // Never surfaces a redirect URI pointing at a process that would receive the
      // authorization code and do who knows what with it.
      await expect(waiting.listen(port)).rejects.toThrow(`OAuth callback port ${port}`);
      expect(waiting.getRedirectPort()).toBeUndefined();

      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    });

    it('refuses to guest for a host record whose process is gone', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      // The record is on disk and the port is held, but its owner is not running.
      const orphaned = peer({ isPidAlive: () => false });

      await expect(orphaned.listen(port)).rejects.toThrow('cannot forward callbacks');
    });

    it('joins a live host and advertises the same redirect port', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      await host.reserve('host-state');
      const guest = peer();

      await expect(guest.listen(port)).resolves.toBe(port);
      expect(guest.getPort()).toBeUndefined();
      expect(guest.getRedirectPort()).toBe(port);
    });

    it('brokers a guest authorization through the host', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);

      await guest.reserve('guest-state');
      const pending = guest.waitForCallback('guest-state');

      expect(await callback(port, 'state=guest-state&code=guest-code')).toBe(200);

      await expect(pending).resolves.toEqual({ code: 'guest-code', state: 'guest-state' });
    });

    it('forwards issuer with a brokered guest callback', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);
      await guest.reserve('guest-state');
      const pending = guest.waitForCallback('guest-state');
      expect(await callback(port, 'state=guest-state&code=guest-code&iss=https%3A%2F%2Fissuer.example.test')).toBe(200);
      await expect(pending).resolves.toEqual({
        code: 'guest-code',
        state: 'guest-state',
        iss: 'https://issuer.example.test',
      });
    });

    it('brokers a denial with the same message a local flow raises', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);

      await guest.reserve('guest-state');
      const rejected = expect(guest.waitForCallback('guest-state')).rejects.toThrow('access_denied');

      expect(await callback(port, 'state=guest-state&error=access_denied')).toBe(400);

      await rejected;
    });

    it('brokers a redirect that carried no code', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);

      await guest.reserve('guest-state');
      const rejected = expect(guest.waitForCallback('guest-state')).rejects.toThrow('did not include a code');

      await callback(port, 'state=guest-state');

      await rejected;
    });

    it('still refuses a state nobody reserved', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);

      expect(await callback(port, 'state=unknown&code=abc')).toBe(400);
    });

    it('holds the port while a peer is still waiting', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);
      await guest.reserve('guest-state');
      const guestPending = guest.waitForCallback('guest-state');

      // The host's own flow settles; the peer's has not.
      await host.reserve('host-state');
      const hostPending = host.waitForCallback('host-state');
      await callback(port, 'state=host-state&code=host-code');
      await hostPending;

      expect(host.getPort()).toBe(port);

      guest.cancel('guest-state');
      await expect(guestPending).rejects.toThrow('cancelled');
    });

    it('promotes a guest once the host lets the port go', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);
      await guest.reserve('guest-state');
      const pending = guest.waitForCallback('guest-state');

      await host.close();

      // The guest keeps retrying the bind, so the redirect lands on it directly.
      await vi.waitFor(() => {
        expect(guest.getPort()).toBe(port);
      });
      await callback(port, 'state=guest-state&code=promoted-code');

      await expect(pending).resolves.toEqual({ code: 'promoted-code', state: 'guest-state' });
    });

    it('takes a reservation down when its flow is cancelled', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);
      await guest.reserve('guest-state');
      const pending = guest.waitForCallback('guest-state');

      guest.cancel('guest-state');
      await expect(pending).rejects.toThrow('cancelled');

      // With nothing left waiting, the host is free to give the port back.
      await vi.waitFor(async () => {
        expect(await readdir(join(rendezvousDir, String(port)))).not.toContain(
          `${createHash('sha256').update('guest-state').digest('hex')}.reserved`,
        );
      });
    });

    it('rejects a guest wait for a state that was never reserved', async () => {
      const port = await freePort();
      const host = peer();
      await host.listen(port);
      const guest = peer();
      await guest.listen(port);

      await expect(guest.waitForCallback('unreserved')).rejects.toThrow('reserve the state');
    });
  });
});
