import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import { createTestHarness, experimental_readRawConfig, type TestHarness } from 'wrangler';

import { VIRTUAL_WORKER_ALIASES } from '../../edgeBuild';

/** What a host puts in its proof and a client sees as the Cloud's own origin. Not the address the test dials. */
export const PRIVATE_RELAY_FIXTURE_ORIGIN = 'https://cloud.test';

export interface PrivateRelayFixtureEnrollment {
  readonly publicKey: string;
  readonly generation: number;
}

export interface PrivateRelayFixture {
  /** The Cloud origin a host signs into its proof. It differs from `address`, which is only where TLS listens. */
  readonly origin: string;
  /** `wss://127.0.0.1:<port>`, served over TLS by a scratch certificate. */
  readonly address: string;
  /** PEM of the scratch certificate. Trust it with a client's `ca` option; never disable verification. */
  readonly caPem: string;
  /** The relay URL for one host and role. */
  url(org: string, hostId: string, role: 'host' | 'client'): string;
  /** Sets what the stand-in hosted sign-in object reports for `calendarHostEnrollment(org, hostId)`. */
  enroll(org: string, hostId: string, enrollment: PrivateRelayFixtureEnrollment | null): Promise<void>;
  /** Unloads the host's Durable Object from memory while keeping its sockets, so state must come back from attachments. */
  hibernate(org: string, hostId: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * The real broker in real workerd, reachable over TLS on the loopback interface.
 *
 * workerd serves plain HTTP locally and presents each request to the Worker as `https://cloud.test`, which is
 * what the broker requires. A small Node TLS terminator in front of it gives clients a `wss://` address with a
 * certificate they can trust explicitly. The broker is the production class, with short test timings.
 */
export async function startPrivateRelayFixture(
  timings: { pendingMs?: number; revalidateMs?: number } = {},
): Promise<PrivateRelayFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'po-private-relay-fixture-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'extendedKeyUsage=serverAuth',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const fixtureRoot = import.meta.dirname;
  const { env: _env, ...rawConfig } = experimental_readRawConfig({
    config: join(fixtureRoot, 'wrangler.jsonc'),
  }).rawConfig;
  const harness: TestHarness = createTestHarness({
    root: fixtureRoot,
    // The broker's production windows by default; a caller can shorten them to watch expiry.
    workers: [
      {
        config: {
          ...rawConfig,
          alias: {
            ...rawConfig.alias,
            ...VIRTUAL_WORKER_ALIASES,
          },
          vars: {
            ...rawConfig.vars,
            RELAY_PENDING_MS: String(timings.pendingMs ?? 15_000),
            RELAY_REVALIDATE_MS: String(timings.revalidateMs ?? 30_000),
          },
        },
      },
    ],
  });
  const upstream = (await harness.listen()).url;
  const tunnels = new Set<Duplex>();
  const terminator: Server = createServer({ key: readFileSync(key), cert: readFileSync(cert) });
  terminator.on('request', (_request, response) => {
    response.writeHead(426).end();
  });
  // A WebSocket upgrade is a raw byte stream after the request head, so it is replayed and then piped through.
  terminator.on('upgrade', (request, socket, head) => {
    const onward = connect(Number(upstream.port), upstream.hostname);
    tunnels.add(socket);
    tunnels.add(onward);
    const end = () => {
      socket.destroy();
      onward.destroy();
      tunnels.delete(socket);
      tunnels.delete(onward);
    };
    socket.on('error', end).on('close', end);
    onward.on('error', end).on('close', end);
    const lines = [`${request.method} ${request.url} HTTP/1.1`];
    for (let index = 0; index < request.rawHeaders.length; index += 2)
      lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`);
    onward.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) onward.write(head);
    socket.pipe(onward);
    onward.pipe(socket);
  });
  await new Promise<void>((done) => terminator.listen(0, '127.0.0.1', done));
  const address = `wss://127.0.0.1:${String((terminator.address() as AddressInfo).port)}`;

  return {
    origin: PRIVATE_RELAY_FIXTURE_ORIGIN,
    address,
    caPem: readFileSync(cert, 'utf8'),
    url: (org, hostId, role) => `${address}/api/private-relay/${org}/${hostId}?role=${role}`,
    async enroll(org, hostId, enrollment) {
      const response = await harness.fetch(`${PRIVATE_RELAY_FIXTURE_ORIGIN}/__enroll`, {
        method: 'POST',
        body: JSON.stringify({ org, host: hostId, enrollment }),
      });
      if (!response.ok) throw new Error('The fixture could not record the enrollment.');
    },
    async hibernate(org, hostId) {
      await harness
        .getWorker()
        .evictDurableObject('PO_NETWORKS', { name: `private-relay:${org}:${hostId}`, webSockets: 'hibernate' });
    },
    async close() {
      for (const tunnel of tunnels) tunnel.destroy();
      await new Promise<void>((done) => terminator.close(() => done()));
      await harness.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
