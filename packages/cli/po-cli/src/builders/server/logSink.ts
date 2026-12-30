import { resolveLogSinkPort } from '@agimon-ai/po-logsink';
import { Data, Effect, Result } from 'effect';

import { cliHost, fileURLToPath } from '../../bin/hostBootstrap';

// Collector coordination allows a 5 s existing-owner probe and three 5 s
// startup probes plus retry cleanup. Keep the nonfatal host deadline aligned.
const START_TIMEOUT_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 4_000;
const HEALTH_TIMEOUT_MS = 750;
const DISCOVERY_INTERVAL_MS = 1_100;

class LogSinkHealthFailure extends Data.TaggedError('LogSinkHealthFailure')<{ readonly cause: unknown }> {}

async function healthy(
  env: Record<string, string | undefined>,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<string | undefined> {
  // Registry discovery may wait on a broken daemon's health endpoint. The
  // server must still start, without allowing that endpoint to select a local
  // fallback or hold the startup path indefinitely.
  const outcome = await cliHost.run(
    Effect.tryPromise({
      try: () => resolveLogSinkPort({ env, healthCheck: true }),
      catch: (cause) => new LogSinkHealthFailure({ cause }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.undefined,
      }),
      Effect.result,
    ),
  );
  if (Result.isFailure(outcome)) throw outcome.failure.cause;
  return outcome.success?.endpoint;
}

/** Attach to the shared daemon or start it through its published CLI. Never own its shutdown. */
export async function ensureGlobalLogSink(options: {
  cwd: string;
  env: Record<string, string | undefined>;
  notice: (message: string) => void;
}): Promise<string | undefined> {
  const { cwd, env, notice } = options;
  const startupDeadline = Date.now() + START_TIMEOUT_MS;
  let failure: string | undefined;
  try {
    const endpoint = await healthy(env);
    if (endpoint) return endpoint;
    const cli = fileURLToPath(import.meta.resolve('@agimon-ai/po-logsink/cli'));
    if (!cliHost.execPath) throw new Error('Host executable is unavailable.');
    await cliHost.runExecutable(cliHost.execPath, [cli, 'start', '--global', '--http-only'], {
      cwd,
      env,
      timeout: Math.max(1, startupDeadline - Date.now() - DISCOVERY_TIMEOUT_MS),
      maxBuffer: 64 * 1024,
    });
  } catch (error) {
    const metadata = (typeof error === 'object' && error !== null ? error : {}) as {
      code?: unknown;
      signal?: unknown;
      killed?: unknown;
    };
    const code =
      typeof metadata.code === 'number' && Number.isInteger(metadata.code)
        ? metadata.code
        : typeof metadata.code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(metadata.code)
          ? metadata.code
          : 'unknown';
    const signal =
      typeof metadata.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/u.test(metadata.signal) ? metadata.signal : 'none';
    failure = `launcher failed (code=${code}, signal=${signal}, killed=${metadata.killed === true})`;
  }

  const deadline = Math.min(startupDeadline, Date.now() + DISCOVERY_TIMEOUT_MS);
  while (Date.now() < deadline) {
    try {
      const endpoint = await healthy(env, Math.min(HEALTH_TIMEOUT_MS, deadline - Date.now()));
      if (endpoint) return endpoint;
    } catch {
      failure ??= 'registry discovery failed';
      break;
    }
    if (Date.now() + DISCOVERY_INTERVAL_MS > deadline) break;
    await cliHost.sleep(DISCOVERY_INTERVAL_MS);
  }

  notice(`Global log sink unavailable: ${failure ?? 'healthy discovery timed out'}. Telemetry remains nonfatal.`);
  return undefined;
}
