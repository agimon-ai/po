/**
 * The detached unkernel runner: `node unkernelRunner.mjs <config.json> <token-file>`. It boots one workspace's guest
 * and forwards its server to host loopback until it is signalled or the guest ends. `unkernel` is an optional peer,
 * loaded here only, never bundled. `--check` exits 0 only when the peer loads and this Node can run it.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { Duplex } from 'node:stream';
import type { ReadableWritablePair } from 'node:stream/web';

import type { PoHostNetworkService, PoHostProcessService } from '@agimon-ai/po-contract';
import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { Effect } from 'effect';

import {
  createLoopbackForwarder,
  fileExists,
  hostAddresses,
  readRunnerBootstrap,
} from '../services/sandboxProcessHost';
import type { SandboxRunnerFs } from '../services/sandboxProcessHost/type';
import { parseRunnerConfig, runUnkernelGuest } from '../services/unkernelGuest';
import type { UnkernelModule } from '../services/unkernelGuest/type';

const UNKERNEL_ENTRY = 'unkernel/node';
const PEER_MISSING = 'The unkernel sandbox needs the optional unkernel package installed beside Po.';

async function loadUnkernel(): Promise<UnkernelModule> {
  // A variable specifier keeps the optional peer out of the bundle and out of the type graph.
  const specifier: string = UNKERNEL_ENTRY;
  try {
    return (await import(specifier)) as UnkernelModule;
  } catch (error) {
    throw new Error(PEER_MISSING, { cause: error });
  }
}

async function check(): Promise<void> {
  const support = await (await loadUnkernel()).checkSupport();
  if (!support.ok) throw new Error(`This Node cannot run unkernel: ${support.problems.join('; ')}`);
  process.stdout.write('unkernel ready\n');
}

async function main(): Promise<void> {
  if (process.argv[2] === '--check') return check();
  const [configPath, tokenPath] = process.argv.slice(2);
  if (configPath === undefined || tokenPath === undefined)
    throw new Error('Usage: unkernelRunner <config.json> <token-file> | --check');
  const runnerFs: SandboxRunnerFs = {
    readUtf8: (filePath) => fs.readFile(filePath, 'utf8'),
    exists: async (filePath) => {
      try {
        await fs.access(filePath);
        return true;
      } catch {
        return false;
      }
    },
  };
  const hostProcess: Pick<PoHostProcessService, 'networkInterfaces'> = {
    networkInterfaces: os.networkInterfaces,
  };
  const hostNetwork: Pick<PoHostNetworkService, 'createLoopbackForwarder'> = {
    async createLoopbackForwarder(port, connectStream) {
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => sockets.delete(socket));
        connectStream().then(
          (stream) => {
            const duplex = Duplex.fromWeb(stream as ReadableWritablePair);
            socket.pipe(duplex).pipe(socket);
            socket.once('close', () => duplex.destroy());
            duplex.once('close', () => socket.destroy());
            duplex.once('error', () => socket.destroy());
          },
          () => socket.destroy(),
        );
      });
      await runAtBoundary(
        Effect.callback<void, Error>((resume) => {
          const onError = (error: Error) => {
            resume(Effect.fail(error));
          };
          server.once('error', onError);
          server.listen(port, '127.0.0.1', () => {
            server.off('error', onError);
            resume(Effect.void);
          });
          return Effect.sync(() => {
            server.off('error', onError);
            server.close();
          });
        }),
      );
      return {
        close: () =>
          runAtBoundary(
            Effect.callback<void>((resume) => {
              for (const socket of sockets) socket.destroy();
              server.close(() => resume(Effect.void));
            }),
          ),
      };
    },
  };
  const bootstrap = await readRunnerBootstrap(runnerFs, configPath, tokenPath);
  const config = parseRunnerConfig(bootstrap.config);
  const unkernel = await loadUnkernel();
  const guest = await runUnkernelGuest({
    unkernel,
    config,
    token: bootstrap.token,
    hostAddresses: hostAddresses(hostProcess),
    diskExists: (filePath) => fileExists(runnerFs, filePath),
    forward: (port, connectGuest) => createLoopbackForwarder(hostNetwork, port, connectGuest),
    log: (text) => process.stdout.write(text),
  });
  process.stdout.write(`unkernel runner ready on 127.0.0.1:${String(config.port)}\n`);
  let stopping = false;
  const stop = (code: number) => {
    if (stopping) return;
    stopping = true;
    void guest
      .stop()
      .catch((error: unknown) => process.stderr.write(`unkernel runner stop: ${String(error)}\n`))
      .finally(() => process.exit(code));
  };
  process.once('SIGTERM', () => stop(0));
  process.once('SIGINT', () => stop(0));
  await guest.ended;
  process.stderr.write('unkernel runner: the guest server ended.\n');
  stop(1);
}

main().catch((error: unknown) => {
  process.stderr.write(`unkernel runner failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
