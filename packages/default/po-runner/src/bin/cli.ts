#!/usr/bin/env node

import { NodePlatformLive } from '@agimon-ai/po-host-node';
import { loadRuntimeCliLocale } from '@agimon-ai/po-host-node/piSettings';
import { Bytes, Context, Effect, Path } from 'effect';

import vi from '../../locales/vi.json' with { type: 'json' };
import zhCN from '../../locales/zh-CN.json' with { type: 'json' };
import { rethrowRunnerCause, runnerBoundaryFailure } from '../models/runnerBoundaryFailure';
import { parseRunnerCli, type CliDependencies } from '../services/cliApp';
import { createRunnerDependencies } from '../services/runnerDependencies/sync';
import { bindRunnerEffects, type RunnerEffects } from '../services/runnerEffects';
import { createRunnerSequenceStore } from '../services/runnerSequenceStore';
import { inheritedSessionId } from '../services/session';
import { isCliEntry } from './cli/sync';
import { createNodeRunnerPlatform } from './platform';
import { createRunnerTelemetry } from './telemetry';

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin)
    chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(Bytes.concat(chunks));
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  // Standalone CLI has no mounted Po host. Its invocation is the owning scope.
  return Effect.runPromiseWith(Context.empty())(
    Effect.scoped(
      Effect.gen(function* () {
        const platform = createNodeRunnerPlatform();
        const runtime = platform.hostRuntime;
        const home = runtime.homeDirectory;
        if (!home) return yield* Effect.fail(runnerBoundaryFailure(new Error('Runner requires a home directory')));
        const environment = Object.freeze({ ...runtime.environment });
        const cliText = yield* Effect.tryPromise({
          try: () => loadRuntimeCliLocale(environment, home, { vi, 'zh-CN': zhCN }),
          catch: runnerBoundaryFailure,
        });
        const execute = parseRunnerCli(argv, {
          translate: cliText,
          stdout: (text) => process.stdout.write(text + '\n'),
          stderr: (text) => process.stderr.write(text + '\n'),
        });
        if (typeof execute === 'number') return execute;
        const effects = yield* bindRunnerEffects;
        const path = yield* Path.Path;
        return yield* Effect.tryPromise({
          try: () => runCommand(execute, argv, environment, cliText, effects, path, platform),
          catch: runnerBoundaryFailure,
        });
      }),
    ).pipe(Effect.provide(NodePlatformLive)),
  ).catch(rethrowRunnerCause);
}

async function runCommand(
  execute: (dependencies: CliDependencies) => Promise<number>,
  argv: readonly string[],
  environment: Readonly<Record<string, string | undefined>>,
  cliText: Awaited<ReturnType<typeof loadRuntimeCliLocale>>,
  effects: RunnerEffects,
  path: Path.Path,
  platform: ReturnType<typeof createNodeRunnerPlatform>,
): Promise<number> {
  const startedAt = Date.now();
  const telemetry = createRunnerTelemetry({
    serviceName: 'po-runner-cli',
    packageName: '@agimon-ai/po-runner',
    env: environment,
    enableLogs: true,
    enableTraces: true,
  });
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let closeRegistry: (() => void) | undefined;
  try {
    const cwd = platform.hostProcess.cwd();
    const container = createRunnerDependencies({ effects, environment, cwd, platform });
    const registry = container.runnerRegistry;
    closeRegistry = () => registry.close();
    const sessionId = inheritedSessionId(environment);
    const sequences = sessionId
      ? createRunnerSequenceStore(effects, platform.fs, path, container.paths, sessionId)
      : undefined;
    const exitCode = await execute({
      effects,
      platform,
      registry,
      translate: cliText,
      launcher: container.launcher,
      rmuxBackend: container.rmuxBackend,
      logReader: container.logReader,
      env: environment,
      sequences,
      stdout: (text) => {
        const output = text.endsWith('\n') ? text : `${text}\n`;
        stdoutBytes += new TextEncoder().encode(output).byteLength;
        process.stdout.write(output);
      },
      stderr: (text) => {
        const output = text.endsWith('\n') ? text : `${text}\n`;
        stderrBytes += new TextEncoder().encode(output).byteLength;
        process.stderr.write(output);
      },
      readStdin,
    });
    await telemetry.recordEvent('po_runner.cli_finished', {
      outcome: exitCode === 0 ? 'completed' : 'failed',
      'runner.exit_code': exitCode,
      duration_ms: Date.now() - startedAt,
      'runner.argument_count': argv.length,
      'runner.stdout_bytes': stdoutBytes,
      'runner.stderr_bytes': stderrBytes,
    });
    return exitCode;
  } catch (error) {
    await telemetry.recordError('po_runner.cli_failed', error, {
      duration_ms: Date.now() - startedAt,
      'runner.argument_count': argv.length,
      'runner.stdout_bytes': stdoutBytes,
      'runner.stderr_bytes': stderrBytes,
    });
    throw error;
  } finally {
    try {
      closeRegistry?.();
    } finally {
      await telemetry.shutdown();
    }
  }
}

void (async () => {
  const entry = process.argv[1];
  if (!entry) return;
  if (await isCliEntry(entry, import.meta.url)) process.exitCode = await main();
})().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
