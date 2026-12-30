import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';

import { createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';

import type { HeadlessChildProcess, HeadlessProcessHost } from '../adapters/headlessProcess';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    // EPERM means the process exists but belongs to another user.
    return code !== 'ESRCH';
  }
}

/**
 * Node host implementation for `startHeadless` and `reclaimAbandonedTokenDirs`.
 * Lives under `src/bin/` so runtime adapters stay free of direct Node builtins.
 */
export function createNodeHeadlessProcessHost(): HeadlessProcessHost {
  const hostPath = Effect.runSync(
    Effect.gen(function* () {
      return yield* Path.Path;
    }).pipe(Effect.provide(createNodePlatformBaseLayer())),
  );

  return {
    path: hostPath,
    tmpdir: () => os.tmpdir(),
    pid: process.pid,
    execPath: process.execPath,
    isProcessAlive,
    resolvePackageJson: (parentUrl, specifier) => createRequire(parentUrl).resolve(specifier),
    files: {
      readdir: (dirPath) => fs.readdir(dirPath),
      readFile: (filePath, encoding) => fs.readFile(filePath, encoding),
      writeFile: (filePath, data, options) => fs.writeFile(filePath, data, options),
      rm: (targetPath, options) => fs.rm(targetPath, options),
      access: (targetPath) => fs.access(targetPath),
      mkdtemp: (prefix) => fs.mkdtemp(prefix),
      chmod: (targetPath, mode) => fs.chmod(targetPath, mode),
    },
    net: {
      configureWorkerSockets(port, signal) {
        // Undici sets even the default TOS on HTTP/1 writes. On macOS a reset
        // can make that throw EINVAL outside fetch's rejection path. Local
        // worker traffic needs no QoS. Leave other sockets and TCP errors alone.
        const connected = channel('undici:client:connected');
        const configure = (message: unknown): void => {
          const socket = (message as { socket?: unknown } | null)?.socket;
          if (!(socket instanceof net.Socket) || socket.remotePort !== port) return;
          if (socket.remoteAddress !== '127.0.0.1' && socket.remoteAddress !== '::1') return;
          Reflect.set(socket, 'setTypeOfService', undefined);
        };
        connected.subscribe(configure);
        signal.addEventListener('abort', () => connected.unsubscribe(configure), { once: true });
      },
      isListening(host, port, timeoutMs) {
        return Effect.runPromise(
          Effect.callback<boolean>((resume) => {
            const socket = net.connect({ host, port });
            const cleanup = (): void => {
              socket.off('connect', onConnect);
              socket.off('error', onError);
              socket.off('timeout', onTimeout);
              socket.destroy();
            };
            const settle = (answer: boolean): void => {
              cleanup();
              resume(Effect.succeed(answer));
            };
            const onTimeout = () => settle(false);
            const onConnect = () => settle(true);
            const onError = () => settle(false);
            socket.setTimeout(timeoutMs, onTimeout);
            socket.once('connect', onConnect);
            socket.once('error', onError);
            return Effect.sync(cleanup);
          }),
        );
      },
      async availablePort(host) {
        return await Effect.runPromise(
          Effect.acquireUseRelease(
            Effect.callback<net.Server, Error>((resume) => {
              const probe = net.createServer();
              const onError = (error: Error) => {
                probe.off('listening', onListening);
                resume(Effect.fail(error));
              };
              const onListening = () => {
                probe.off('error', onError);
                resume(Effect.succeed(probe));
              };
              probe.once('error', onError);
              probe.once('listening', onListening);
              probe.listen(0, host);
              return Effect.sync(() => {
                probe.off('error', onError);
                probe.off('listening', onListening);
                if (probe.listening) probe.close();
              });
            }),
            (probe) => Effect.sync(() => (probe.address() as net.AddressInfo).port),
            (probe) =>
              Effect.callback<void>((resume) => {
                probe.close(() => resume(Effect.void));
              }),
          ),
        );
      },
    },
    spawn: (command, args, options) =>
      spawn(command, args, {
        env: options.env,
        stdio: [...options.stdio],
      }) as unknown as HeadlessChildProcess,
  };
}
