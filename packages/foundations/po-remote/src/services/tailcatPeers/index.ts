import { Effect } from 'effect';

import { tailcatClientKey } from '../remoteAccess';
import { decoder } from '../remoteBytes';
import { standaloneRunEffect, standaloneTimer } from '../remoteJobs';
import { redactTailcat } from '../tunnelOutput';
import type { TailcatChildProcess, TailcatPeersOptions, TailcatPeersPort } from './type';

const CLIENT_KEY_FILE = 'client.private.json';
const ADDRESS = /^tc[A-Za-z0-9_-]{20,512}$/u;
const NODE_KEY = /^nodekey:[0-9a-f]{64}$/u;
const FORWARDING = /# forwarding 127\.0\.0\.1:(\d{1,5}) -> remote/u;
/** The port every Po Tailcat listener serves (`tailcatArgs`), so a peer only ever shares its address. */
const PEER_PORT = 80;
const START_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;
const TERMINATE_GRACE_MS = 2000;

interface Forward {
  address: string;
  child: TailcatChildProcess;
  origin?: string;
}

/** Any HTTP answer proves the forward reaches the peer's listener; only a network failure does not. */
function createDefaultProbe(
  request?: (input: URL | string, init?: RequestInit) => Promise<Response>,
): (origin: string, signal: AbortSignal) => Promise<void> {
  return async (origin, signal) => {
    if (!request) throw new Error('Tailcat probe requires an injected fetch capability.');
    await request(new URL('/api/health', origin), { redirect: 'manual', signal });
  };
}

export function createTailcatPeers(options: TailcatPeersOptions): TailcatPeersPort {
  const schedule = options.timer ?? standaloneTimer;
  const runEffect = options.runEffect ?? standaloneRunEffect;
  const { fs, hostProcess, spawnProcess } = options;
  const probe = options.probe ?? createDefaultProbe(options.fetch);
  const notice = (message: string): void => options.onNotice?.(redactTailcat(message));
  const { path } = options;
  const keyFile = path.join(options.stateDir, 'tailcat', CLIENT_KEY_FILE);
  const forwards = new Map<string, Forward>();
  let closed = false;

  const kill = (child: TailcatChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void => {
    try {
      child.kill(signal);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ESRCH') notice(`Could not stop a Tailcat forward: ${String(error)}`);
    }
  };
  // sync: the exit handler cannot await, and a forward must never outlive the hub.
  const onProcessExit = (): void => {
    for (const forward of forwards.values()) kill(forward.child, 'SIGKILL');
  };
  const disposeExit = hostProcess?.onExit?.(onProcessExit);

  const stop = async (hostId: string): Promise<void> => {
    const forward = forwards.get(hostId);
    if (forward === undefined) return;
    forwards.delete(hostId);
    const { child } = forward;
    if (child.exitCode !== null || child.signalCode !== null) return;
    await runEffect(
      Effect.callback<void>((resume) => {
        const onExit = (): void => {
          cancelEscalation();
          resume(Effect.void);
        };
        const cancelEscalation = schedule(() => kill(child, 'SIGKILL'), TERMINATE_GRACE_MS);
        child.once('exit', onExit);
        kill(child, 'SIGTERM');
        return Effect.sync(() => {
          cancelEscalation();
          child.off('exit', onExit);
        });
      }),
    );
  };

  /** Spawns one forward and resolves its loopback origin, or undefined when it never started listening. */
  const start = async (binary: string, hostId: string, address: string): Promise<Forward | undefined> => {
    if (spawnProcess === undefined) {
      notice('Tailcat forward requires a host process spawner');
      return undefined;
    }
    // ponytail: tailcat forward takes the address only as an argument, so local users can read it in ps. It lets a
    // host knock, never enter: the peer's allowlist and Po's envelopes still decide. Move to a file flag if one ships.
    const child = spawnProcess(
      binary,
      [`--key=${keyFile}`, 'forward', '--bind=127.0.0.1', address, `0:${String(PEER_PORT)}`],
      { detached: false, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const forward: Forward = { address, child };
    child.once('exit', (code) => {
      if (forwards.get(hostId) !== forward) return;
      forwards.delete(hostId);
      notice(`Tailcat forward to host ${hostId} exited (${String(code)}); the next roster sync retries it`);
    });
    const readForwardPort = (resume: (value: number | undefined) => void): (() => void) => {
      let stderr = '';
      let doneCalled = false;
      const cleanup = (): void => {
        cancelDeadline();
        child.stderr?.off('data', read);
        child.off('exit', exited);
        child.off('error', exited);
      };
      const done = (value: number | undefined): void => {
        if (doneCalled) return;
        doneCalled = true;
        cleanup();
        resume(value);
      };
      const read = (data: Uint8Array): void => {
        stderr += decoder.decode(data);
        const match = FORWARDING.exec(stderr);
        if (match) done(Number(match[1]));
      };
      const exited = (): void => done(undefined);
      const cancelDeadline = schedule(exited, START_TIMEOUT_MS);
      child.stderr?.on('data', read);
      child.once('exit', exited);
      child.once('error', exited);
      return cleanup;
    };
    const port = await runEffect(
      Effect.callback<number | undefined>((resume) =>
        Effect.sync(readForwardPort((value) => resume(Effect.succeed(value)))),
      ),
    );
    if (port === undefined || port <= 0 || port > 65_535) {
      kill(child, 'SIGKILL');
      return undefined;
    }
    forward.origin = `http://127.0.0.1:${String(port)}`;
    return forward;
  };

  const peers: TailcatPeersPort = {
    async nodeKey() {
      if ((await options.binary()) === undefined) return undefined;
      if (fs === undefined) throw new Error('TailcatPeers requires a host filesystem capability.');
      try {
        await fs.access(keyFile);
      } catch {
        await fs.mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
        await fs
          .writeFile(keyFile, tailcatClientKey(options.hostCrypto).privateKey, { mode: 0o600, flag: 'wx' })
          .catch((error: unknown) => {
            // Another start wrote it first; that key is as good as this one.
            if ((error as { code?: string }).code !== 'EEXIST') throw error;
          });
      }
      await fs.chmod(keyFile, 0o600);
      const key = (JSON.parse(await fs.readFile(keyFile, 'utf8')) as { public_key?: unknown }).public_key;
      return typeof key === 'string' && NODE_KEY.test(key) ? key : undefined;
    },
    origin: (hostId) => forwards.get(hostId)?.origin,
    async connect(hostId, address) {
      if (closed || !ADDRESS.test(address)) return false;
      const current = forwards.get(hostId);
      if (current?.address === address && current.origin !== undefined) return true;
      await stop(hostId);
      const binary = await options.binary();
      if (binary === undefined || closed || (await peers.nodeKey()) === undefined) return false;
      const forward = await start(binary, hostId, address);
      if (forward?.origin === undefined) {
        notice(`Tailcat forward to host ${hostId} did not start`);
        return false;
      }
      // The origin is published only after one round trip, so a dead peer never costs a dialer its timeout.
      const pending = forward.origin;
      forward.origin = undefined;
      forwards.set(hostId, forward);
      try {
        await probe(pending, AbortSignal.timeout(PROBE_TIMEOUT_MS));
      } catch (error) {
        notice(
          `Tailcat forward to host ${hostId} did not answer: ${error instanceof Error ? error.message : String(error)}`,
        );
        await stop(hostId);
        return false;
      }
      if (closed || forwards.get(hostId) !== forward) return false;
      forward.origin = pending;
      return true;
    },
    retain(hostIds) {
      for (const hostId of forwards.keys()) if (!hostIds.has(hostId)) void stop(hostId);
    },
    async close() {
      closed = true;
      disposeExit?.();
      await Promise.all([...forwards.keys()].map(stop));
    },
  };
  return peers;
}
