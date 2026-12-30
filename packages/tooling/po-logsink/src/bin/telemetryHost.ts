/**
 * Node host adapter for @agimon-ai/po-logsink telemetry.
 *
 * Keeps Node builtin imports isolated behind an explicit adapter so
 * `src/telemetry/node.ts` receives async context, filesystem, path, and
 * process capabilities via DI.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { access, appendFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';

import type { PoAsyncContextService } from '@agimon-ai/po-contract';

import type { NodeTelemetryHost } from '../telemetry/node.js';
import { resolveLogSinkOtelEndpoint, type ResolveLogSinkPortOptions } from '../utils/resolveLogSinkPort.js';
import { createNodeLogSinkConfigHost } from './nodeHost.js';

export function discoverTelemetryEndpoint(options: ResolveLogSinkPortOptions) {
  const host = options.host ?? createNodeLogSinkConfigHost();
  return resolveLogSinkOtelEndpoint({ ...options, host, env: options.env ?? host.env, path: options.path ?? path });
}

const PROCESS_STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

function createNodeAsyncContext(): PoAsyncContextService {
  return {
    create<T>() {
      const storage = new AsyncLocalStorage<T>();
      return {
        run: <R>(value: T, fn: () => R): R => storage.run(value, fn),
        current: (): T | undefined => storage.getStore(),
      };
    },
  };
}

export function createNodeTelemetryHost(
  overrides?: Partial<Omit<NodeTelemetryHost, 'asyncContext' | 'fs' | 'path'>>,
): NodeTelemetryHost {
  return {
    asyncContext: createNodeAsyncContext(),
    fs: {
      access,
      appendFile,
      mkdir,
      rename,
      stat,
    },
    path,
    cwd: overrides?.cwd ?? (() => process.cwd()),
    env: overrides?.env ?? process.env,
    processIdentity: overrides?.processIdentity ?? {
      pid: process.pid,
      parentPid: process.ppid,
      startedAt: PROCESS_STARTED_AT,
    },
    writeStderr:
      overrides?.writeStderr ??
      ((message) => {
        process.stderr.write(message);
      }),
  };
}
