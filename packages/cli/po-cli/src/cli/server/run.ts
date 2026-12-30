import { initializeGlobalPoConfigAsync } from '@agimon-ai/po-config/init';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../bin/hostBootstrap';
import { registerPoHost } from '../../composition/poHostRegistry';
import { resolveHarnessOptions } from '../harnessOptions';
import { parseServeOptions } from './options';

/** Registers this host in the Po home's registry. Never fatal if registration fails. */
async function registerServerHost(
  homeDirectory: string,
  environment: Record<string, string | undefined>,
): Promise<() => Promise<void>> {
  const poHome = poHomeDirectory(homeDirectory, environment, cliHost.path);
  try {
    return await registerPoHost(poHome);
  } catch (error) {
    process.stderr.write(
      `[po-server] Could not register Po host: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return async () => undefined;
  }
}

export async function runServer(
  args: readonly string[],
  /** Aborting stops the server gracefully, as a termination signal does. */
  stopSignal?: AbortSignal,
): Promise<number> {
  const options = parseServeOptions(args);
  const environment = Object.freeze({ ...cliHost.runtime.environment });
  const homeDirectory = environment.HOME ?? cliHost.homeDirectory;
  await initializeGlobalPoConfigAsync(
    cliHost.files(homeDirectory),
    BACKGROUND_CONTEXT,
    homeDirectory,
    { environment },
    cliHost.path,
  );
  const releaseHost = await registerServerHost(homeDirectory, environment);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // An IPC parent owns this server's lifetime. Its channel closes even when the
  // parent is killed before it can forward a termination signal.
  process.on('disconnect', stop);
  const externalStop = () => controller.abort(stopSignal?.reason);
  stopSignal?.addEventListener('abort', externalStop, { once: true });
  if (stopSignal?.aborted) externalStop();
  try {
    const cwd = process.cwd();
    const notice = (message: string) => void process.stderr.write(`[po-server] ${message}\n`);
    const { runServerRuntime } = await import('../../builders/server/runtime');
    return await runServerRuntime(options, {
      cwd,
      environment,
      parentIpc: process,
      signal: controller.signal,
      resolveHarnessOptions,
      notice,
    });
  } catch (error) {
    throw error instanceof Error ? error : new Error('The Po server failed.', { cause: error });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('disconnect', stop);
    stopSignal?.removeEventListener('abort', externalStop);
    await releaseHost();
  }
}
