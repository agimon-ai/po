import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';

import type { AgyChildProcess, AgyProcessSpawner } from '../../acp.js';

/** Node composition root for spawning Antigravity ACP child processes with Web Streams. */
export const spawnNodeAgyProcess: AgyProcessSpawner = (request) => {
  const child = spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    get pid() {
      return child.pid;
    },
    stdin: Writable.toWeb(child.stdin!),
    stdout: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr!) as ReadableStream<Uint8Array>,
    onError(listener) {
      child.on('error', listener);
    },
    onceExit(listener) {
      child.once('exit', listener);
    },
    kill(signal) {
      return child.kill(signal);
    },
  } satisfies AgyChildProcess;
};
