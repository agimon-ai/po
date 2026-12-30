#!/usr/bin/env node
import { emitAttributedRejection } from '../builders/server/attributedRejections';
import { installProcessGuards } from '../cli/server/processGuards';
import { superviseServer } from '../cli/server/supervise';

// The library finishes bounded cleanup first. A stale handle must not keep this
// standalone CLI alive forever; an unreferenced deadline still lets output drain.
function finish(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 2_000).unref();
}

async function main(): Promise<number> {
  const { serverInformation } = await import('../cli/server/options');
  const { HARNESS_VERSION } = await import('../cli/help');
  const information = serverInformation(process.argv.slice(2), HARNESS_VERSION);
  if (information) {
    process.stdout.write(information);
    return 0;
  }
  if (process.env.PO_SERVER_SUPERVISED !== '1') {
    return superviseServer({
      entry: process.argv[1]!,
      args: process.argv.slice(2),
      environment: process.env,
      notice: (message) => void process.stderr.write(`[po-server] ${message}\n`),
    });
  }

  // Only the worker initializes configuration and imports the runtime.
  const { prepareAgentDirectory } = await import('./agentDirectory');
  await prepareAgentDirectory(process.env).initializeAgentDirectory();
  const { loadCliLocale } = await import('../cli/locale');
  await loadCliLocale(process.env);
  const { runServer } = await import('../cli/server/run');
  const stopController = new AbortController();
  let stopped: Promise<unknown> | undefined;
  const server = runServer(process.argv.slice(2), stopController.signal);
  installProcessGuards({
    write: (message) => void process.stderr.write(message),
    stop: (reason) => {
      stopController.abort(reason);
      // The failure itself is reported by the handler below; here it only ends the stop.
      stopped ??= server.catch(() => undefined);
      return stopped;
    },
    exit: (code) => process.exit(code),
    // The running server feeds a matching probationary generation; other generations only get a health record.
    onAttributedRejection: emitAttributedRejection,
  });
  return server;
}

main().then(finish, (error: unknown) => {
  process.stderr.write(`[po-server] ${error instanceof Error ? error.message : String(error)}\n`);
  finish(1);
});
