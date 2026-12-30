import { formatMessage } from '@agimon-ai/po-core/locale';
import { Command, CommanderError, Option } from 'commander';
import { Effect } from 'effect';

import manifest from '#runner-manifest' with { type: 'json' };

import {
  COMPLETED_STATE,
  DEFAULT_LOG_LINES,
  FOLLOW_INTERVAL_MS,
  STOPPED_REASON,
  TERMINATION_SIGNAL,
} from '../../constants/cliApp';
import { formatUptime } from '../../services/bashResult';
import { inheritedSessionId, requiredSessionId } from '../../services/session';
import type { ILauncher } from '../../types/launcher';
import type { ILogReader } from '../../types/logReader';
import type { IRmuxBackend } from '../../types/rmuxBackend';
import type { IRunnerRegistry, RunnerRecord } from '../../types/runnerRegistry';
import { stopRunnerProcess } from '../reconcile';
import type { RunnerEffects } from '../runnerEffects';
import { requireRunnerHostPlatform, type RunnerHostPlatform } from '../runnerPlatform';
import { isSequenceId, type RunnerSequenceStore } from '../runnerSequenceStore';

const englishCliText: NonNullable<CliDependencies['translate']> = (_key, fallback, vars) =>
  formatMessage(fallback, vars);

const MULTIPLEXER_BACKENDS = Object.freeze(['rmux', 'tmux']);

export interface CliDependencies {
  /** Human CLI copy, supplied by the host in its selected language. */
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  registry: IRunnerRegistry;
  launcher: ILauncher;
  rmuxBackend: IRmuxBackend;
  logReader: ILogReader;
  env?: Record<string, string | undefined>;
  sequences?: RunnerSequenceStore;
  stdout(text: string): void;
  stderr(text: string): void;
  readStdin(): Promise<string>;
  platform?: RunnerHostPlatform;
  effects?: RunnerEffects;
}

interface RunnerOptions {
  id?: string;
  all?: boolean;
  follow?: boolean;
  lines?: string;
  reason?: string;
  enter?: boolean;
  text?: string;
}
type RunnerAction = (dependencies: CliDependencies) => Promise<number>;
type CliText = NonNullable<CliDependencies['translate']>;
function runnerProgram(cliText: CliText) {
  const program = new Command('po-runner')
    .usage('<command>')
    .enablePositionalOptions()
    .helpCommand(false)
    .exitOverride()
    .configureOutput({ writeErr: () => {} })
    .configureHelp({
      subcommandTerm(cmd) {
        const flags = cmd.options
          .filter((o) => !o.hidden && o.long !== '--version')
          .map((o) => '[' + o.flags.replace('<N>', 'N') + ']');
        return [cmd.name(), ...cmd.registeredArguments.map((arg) => '<' + arg.name() + '>'), ...flags].join(' ');
      },
      styleTitle(title) {
        if (title === 'Commands:') return cliText('runner.cli.commands', 'Commands:');
        if (title === 'Options:') return cliText('runner.cli.options', 'Options:');
        return title;
      },
    });
  const reason = cliText('runner.cli.reasonHelp', 'Record a reason for stopping');
  program
    .command('list')
    .description(cliText('runner.cli.listHelp', 'List active runners'))
    .option('--all', cliText('runner.cli.allHelp', 'Include completed runners'));
  program.command('status <id>').description(cliText('runner.cli.statusHelp', 'Inspect a runner or sequence'));
  program
    .command('logs <id>')
    .description(cliText('runner.cli.logsHelp', 'Read runner or sequence output'))
    .option('--lines <N>', cliText('runner.cli.linesHelp', 'Number of recent lines'))
    .option('--follow', cliText('runner.cli.followHelp', 'Stream live output'));
  program
    .command('stop <id>')
    .description(cliText('runner.cli.stopHelp', 'Stop a runner or sequence'))
    .option('--reason <text>', reason);
  program
    .command('stop-all')
    .description(cliText('runner.cli.stopAllHelp', 'Stop all active runners in this session'))
    .option('--reason <text>', reason);
  program
    .command('input <id>')
    .description(cliText('runner.cli.inputHelp', 'Send input from stdin or text'))
    .option('--text <text>', cliText('runner.cli.textHelp', 'Use text instead of stdin'))
    .option('--enter', cliText('runner.cli.enterHelp', 'Append a newline if missing'));
  for (const command of [program, ...program.commands]) {
    command
      .helpOption('-h, --help', cliText('runner.cli.helpFlag', 'Show help'))
      .version(manifest.version, '-V, --version', cliText('runner.cli.versionFlag', 'Print the Runner version'))
      .addOption(new Option('-v').hideHelp());
  }
  return program;
}
function localizedHelp(help: string, cliText: CliText) {
  return (
    help.replace('Usage: po-runner <command>', cliText('runner.cli.usage', 'Usage: po-runner <command>')).trimEnd() +
    '\n\n' +
    cliText(
      'runner.cli.helpFooter',
      'Example: po-runner list --all\nEnvironment: PO_SESSION_ID identifies the session.\nExit codes: 0 success, 1 failure.',
    )
  );
}
export function runnerCliHelp(cliText: CliText = englishCliText): string {
  return localizedHelp(runnerProgram(cliText).helpInformation(), cliText);
}
/** Parse before allocating registry, telemetry or session resources. */
export function parseRunnerCli(
  argv: readonly string[],
  io: Pick<CliDependencies, 'translate' | 'stdout' | 'stderr'>,
): RunnerAction | number {
  const cliText = io.translate ?? englishCliText;
  const program = runnerProgram(cliText);
  let execute: RunnerAction | undefined;
  const handlers = { list, status, logs, stop, 'stop-all': stopAll, input };
  for (const command of [program, ...program.commands]) {
    command.on('option:v', () => {
      io.stdout(manifest.version);
      throw new CommanderError(0, 'commander.version', manifest.version);
    });
    command.configureOutput({
      writeOut: (text) => io.stdout(text.trim() === manifest.version ? manifest.version : localizedHelp(text, cliText)),
    });
    if (command === program) continue;
    command.action(() => {
      const name = command.name() as keyof typeof handlers;
      const options = command.opts<RunnerOptions>();
      const id = command.args[0];
      execute = async (dependencies) => {
        if (!inheritedSessionId(dependencies.env)) {
          dependencies.stderr(
            cliText('runner.cli.sessionRequired', 'PO_SESSION_ID is required for po-runner commands'),
          );
          return 1;
        }
        if (id && isSequenceId(id)) return sequenceCommand(name, { ...options, id }, dependencies);
        return handlers[name]({ ...options, id }, dependencies);
      };
    });
  }
  try {
    program.parse(argv.length ? argv : ['--help'], { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    if (error.exitCode === 0) return 0;
    if (error.code === 'commander.missingArgument')
      io.stderr(cliText('runner.cli.idRequired', 'A runner ID is required'));
    else if (error.code === 'commander.unknownCommand')
      io.stderr(
        cliText('runner.cli.unknownCommand', 'Unknown command.\n\n{help}', {
          help: localizedHelp(program.helpInformation(), cliText),
        }),
      );
    else if (error.code === 'commander.unknownOption')
      io.stderr(cliText('runner.cli.unknownOption', 'Unknown option. Run po-runner --help.'));
    else if (error.code === 'commander.excessArguments')
      io.stderr(cliText('runner.cli.excessArguments', 'Too many arguments. Run po-runner --help.'));
    else if (error.code === 'commander.optionMissingArgument')
      io.stderr(cliText('runner.cli.optionMissingArgument', 'An option requires a value. Run po-runner --help.'));
    else io.stderr(cliText('runner.cli.invalidArguments', 'Invalid arguments. Run po-runner --help.'));
    return 1;
  }
  return execute ?? 1;
}
export async function runCli(argv: readonly string[], dependencies: CliDependencies): Promise<number> {
  const parsed = parseRunnerCli(argv, dependencies);
  return typeof parsed === 'number' ? parsed : parsed(dependencies);
}
async function sequenceCommand(
  command: string,
  args: RunnerOptions & { id: string },
  dependencies: CliDependencies,
): Promise<number> {
  const cliText = dependencies.translate ?? englishCliText;
  const store = dependencies.sequences;
  if (!store) {
    dependencies.stderr(cliText('runner.cli.sequenceUnavailable', 'Sequence controls are unavailable.'));
    return 1;
  }
  const record = await store.get(args.id);
  if (!record) {
    dependencies.stderr(cliText('runner.cli.sequenceMissing', 'No sequence with id {id}', { id: args.id }));
    return 1;
  }
  if (command === 'stop') {
    if (record.state !== 'running') {
      dependencies.stderr(
        cliText('runner.cli.sequenceCompleted', 'Sequence {id} is already completed', { id: record.id }),
      );
      return 1;
    }
    try {
      await store.requestStop(record.id, args.reason);
    } catch (error) {
      dependencies.stderr(error instanceof Error ? error.message : String(error));
      return 1;
    }
    dependencies.stdout(cliText('runner.cli.sequenceStop', 'Stop requested for sequence {id}', { id: record.id }));
    return 0;
  }
  const queued = record.state === 'running' && record.stages.some((stage) => stage.state === 'queued');
  if (command === 'status') {
    dependencies.stdout(
      [
        cliText('runner.cli.labelId', 'ID: {value}', { value: record.id }),
        cliText('runner.cli.labelName', 'Name: {value}', { value: record.name }),
        cliText('runner.cli.labelState', 'State: {value}', { value: record.state }),
        cliText('runner.cli.labelSession', 'Session: {value}', { value: record.sessionId }),
        ...(record.outcome ? [cliText('runner.cli.labelOutcome', 'Outcome: {value}', { value: record.outcome })] : []),
        ...record.stages.map(
          (stage) =>
            cliText('runner.cli.stage', 'Stage {index}: {state}{id}', {
              index: stage.index + 1,
              state: stage.state,
              id: stage.id ? ` (${stage.id})` : '',
            }) +
            (stage.state === 'queued' && stage.queuedBuckets?.length ? ` [${stage.queuedBuckets.join(', ')}]` : ''),
        ),
      ].join('\n'),
    );
    return 0;
  }
  if (command === 'logs') {
    if (args.follow) {
      dependencies.stderr(
        cliText('runner.cli.sequenceLogs', 'Sequence logs are finite snapshots; inspect status before reading again.'),
      );
      return 1;
    }
    if (record.result)
      dependencies.stdout(
        record.result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
      );
    else
      dependencies.stdout(
        [
          queued
            ? cliText('runner.cli.sequenceQueued', 'Sequence {id} is queued. Its waiting stage has no logs yet.', {
                id: record.id,
              })
            : cliText('runner.cli.sequenceRunning', 'Sequence {id} is running.', { id: record.id }),
          ...record.stages.filter((stage) => stage.logPath).map((stage) => `${stage.index + 1}. ${stage.logPath}`),
        ].join('\n'),
      );
    return 0;
  }
  dependencies.stderr(
    command === 'input'
      ? queued
        ? cliText(
            'runner.cli.sequenceInputQueued',
            'Terminal input is unavailable while queued. Use the interactive stage runner ID once it is registered.',
          )
        : cliText(
            'runner.cli.sequenceNoninteractive',
            'Use the registered interactive stage runner ID, not the sequence ID.',
          )
      : cliText('runner.cli.sequenceUnknown', 'Unknown sequence command: {command}', { command }),
  );
  return 1;
}

async function list(args: RunnerOptions, dependencies: CliDependencies): Promise<number> {
  const cliText = dependencies.translate ?? englishCliText;
  const sessionId = requiredSessionId(dependencies.env);
  const records = args.all
    ? await dependencies.registry.listAll(sessionId)
    : await dependencies.registry.listBySession(sessionId);
  const sequences = (await dependencies.sequences?.list(args.all)) ?? [];
  const rows = [
    ...records.map((record) => formatRecord(record, cliText)),
    ...sequences.map((record) => `${record.id}  ${record.state}  sequence  ${record.name}`),
  ];
  dependencies.stdout(rows.length > 0 ? rows.join('\n') : cliText('runner.cli.empty', 'No runners'));
  return 0;
}

async function status(args: RunnerOptions, dependencies: CliDependencies): Promise<number> {
  const cliText = dependencies.translate ?? englishCliText;
  const record = await requiredRecord(args.id, dependencies);
  if (!record) return 1;
  dependencies.stdout(
    [
      cliText('runner.cli.labelId', 'ID: {value}', { value: record.id }),
      cliText('runner.cli.labelName', 'Name: {value}', { value: record.name }),
      cliText('runner.cli.labelState', 'State: {value}', { value: record.state }),
      cliText('runner.cli.labelBackend', 'Backend: {value}', { value: record.backend }),
      ...(record.backendTarget
        ? [cliText('runner.cli.labelBackendTarget', 'Backend target: {value}', { value: record.backendTarget })]
        : []),
      cliText('runner.cli.labelPid', 'PID: {value}', { value: record.pid }),
      cliText('runner.cli.labelCommand', 'Command: {value}', { value: record.command }),
      cliText('runner.cli.labelCwd', 'CWD: {value}', { value: record.cwd }),
      cliText('runner.cli.labelSession', 'Session: {value}', { value: record.sessionId }),
      cliText('runner.cli.labelLog', 'Log: {value}', { value: record.logPath }),
      ...(record.exit ? [cliText('runner.cli.labelExit', 'Exit: {value}', { value: formatExit(record) })] : []),
    ].join('\n'),
  );
  return 0;
}

async function logs(args: RunnerOptions, dependencies: CliDependencies): Promise<number> {
  const cliText = dependencies.translate ?? englishCliText;
  const record = await requiredRecord(args.id, dependencies);
  if (!record) return 1;
  const lines = positiveInteger(args.lines) ?? DEFAULT_LOG_LINES;
  const result = await dependencies.logReader.read(record.logPath, { lines });
  if (!result.exists) {
    dependencies.stderr(cliText('runner.cli.noLog', 'Runner {id} has not written a log yet', { id: record.id }));
    return 1;
  }
  if (result.text) dependencies.stdout(result.text);
  if (!args.follow) return 0;
  return follow(record, result.fileSize, dependencies);
}

async function stop(args: RunnerOptions, dependencies: CliDependencies): Promise<number> {
  const cliText = dependencies.translate ?? englishCliText;
  const record = await requiredRecord(args.id, dependencies);
  if (!record) return 1;
  if (record.state !== 'running') {
    dependencies.stderr(
      cliText('runner.cli.alreadyState', 'Runner {id} is already {state}', { id: record.id, state: record.state }),
    );
    return 1;
  }
  const reason = args.reason;
  if (!(await stopRecord(record, dependencies, reason))) {
    dependencies.stderr(cliText('runner.cli.stopFailed', 'Could not stop runner {id}', { id: record.id }));
    return 1;
  }
  await dependencies.registry.complete(
    record.id,
    {
      reason: STOPPED_REASON,
      code: null,
      signal: TERMINATION_SIGNAL,
      ...(reason ? { stopReason: reason } : {}),
    },
    record.sessionId,
  );
  dependencies.stdout(
    cliText('runner.cli.stopped', 'Stopped {id}\nLog: {path}', { id: record.id, path: record.logPath }),
  );
  return 0;
}

async function stopAll(args: RunnerOptions, dependencies: CliDependencies): Promise<number> {
  const cliText = dependencies.translate ?? englishCliText;
  const sessionId = requiredSessionId(dependencies.env);
  const records = await dependencies.registry.listBySession(sessionId);
  const reason = args.reason;
  for (const sequence of (await dependencies.sequences?.list()) ?? []) {
    await dependencies.sequences!.requestStop(sequence.id, reason);
    dependencies.stdout(cliText('runner.cli.sequenceStop', 'Stop requested for sequence {id}', { id: sequence.id }));
  }
  const stopped: RunnerRecord[] = [];
  for (const record of records) {
    if (!(await stopRecord(record, dependencies, reason))) continue;
    await dependencies.registry.complete(
      record.id,
      {
        reason: STOPPED_REASON,
        code: null,
        signal: TERMINATION_SIGNAL,
        ...(reason ? { stopReason: reason } : {}),
      },
      record.sessionId,
    );
    stopped.push(record);
  }
  dependencies.stdout(
    records.length === 0
      ? cliText('runner.cli.noActive', 'No active runners for session {session}', { session: sessionId })
      : cliText('runner.cli.stoppedMany', 'Stopped {count} runner(s) for session {session}: {ids}', {
          count: stopped.length,
          session: sessionId,
          ids: stopped.map((record) => record.id).join(', '),
        }),
  );
  if (stopped.length !== records.length) {
    dependencies.stderr(
      cliText('runner.cli.stopManyFailed', 'Could not stop {count} runner(s) for session {session}', {
        count: records.length - stopped.length,
        session: sessionId,
      }),
    );
    return 1;
  }
  return 0;
}

async function input(args: RunnerOptions, dependencies: CliDependencies): Promise<number> {
  const cliText = dependencies.translate ?? englishCliText;
  const record = await requiredRecord(args.id, dependencies);
  if (!record) return 1;
  if (record.state === COMPLETED_STATE) {
    dependencies.stderr(
      cliText('runner.cli.completed', 'Runner {id} is already completed; use po-runner logs {id}', { id: record.id }),
    );
    return 1;
  }
  if (!record.interactive) {
    dependencies.stderr(
      cliText('runner.cli.notInteractive', 'Runner {id} was not started with interactive: true', { id: record.id }),
    );
    return 1;
  }
  const supplied = args.text;
  const text = supplied ?? (await dependencies.readStdin());
  const payload = args.enter && !text.endsWith('\n') ? `${text}\n` : text;
  if (!MULTIPLEXER_BACKENDS.includes(record.backend) || !record.backendTarget) {
    dependencies.stderr(
      cliText('runner.cli.noInput', 'Runner {id} uses the {backend} backend, which does not expose CLI input', {
        id: record.id,
        backend: record.backend,
      }),
    );
    return 1;
  }
  if (!(await dependencies.rmuxBackend.input(record.backendTarget, payload))) {
    dependencies.stderr(
      cliText('runner.cli.inputClosed', 'Runner {id} is no longer accepting RMUX input', { id: record.id }),
    );
    return 1;
  }
  dependencies.stdout(cliText('runner.cli.inputSent', 'Sent input to {id}', { id: record.id }));
  return 0;
}

async function requiredRecord(
  id: string | undefined,
  dependencies: CliDependencies,
): Promise<RunnerRecord | undefined> {
  const cliText = dependencies.translate ?? englishCliText;
  if (!id) {
    dependencies.stderr(cliText('runner.cli.idRequired', 'A runner ID is required'));
    return undefined;
  }
  const sessionId = requiredSessionId(dependencies.env);
  const scopedRecord = await dependencies.registry.get(id, sessionId);
  if (!scopedRecord) {
    dependencies.stderr(cliText('runner.cli.missing', 'No runner with id {id}', { id }));
    return undefined;
  }
  return scopedRecord;
}

function formatRecord(record: RunnerRecord, cliText: NonNullable<CliDependencies['translate']>): string {
  const active = cliText('runner.cli.activeLine', '{name}  pid {pid}  up {uptime}{mode}  {command}', {
    name: record.name,
    pid: record.pid,
    uptime: formatUptime(record.startedAt, Date.now()),
    mode: record.interactive ? cliText('runner.cli.interactive', ' interactive') : '',
    command: record.command,
  });
  return `${record.id}  ${record.state}  ${record.backend}  ${active}`;
}

function formatExit(record: RunnerRecord): string {
  const exit = record.exit;
  if (!exit) return 'unknown';
  const detail = exit.code !== null ? ` code ${exit.code}` : exit.signal ? ` ${exit.signal}` : '';
  const attribution = exit.terminationReason ? ` [${exit.terminationReason}]` : '';
  const note = exit.stopReason ? ` (${exit.stopReason})` : '';
  return `${exit.reason}${detail}${attribution}${note}`;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function follow(record: RunnerRecord, initialSize: number, dependencies: CliDependencies): Promise<number> {
  const host = requireRunnerHostPlatform(dependencies.platform, 'cliApp.follow');
  const localFiles = host.hostRuntime.localFiles;
  if (!localFiles) throw new Error('cliApp.follow requires hostRuntime.localFiles.');
  const cliText = dependencies.translate ?? englishCliText;
  const effects = dependencies.effects;
  if (!effects) throw new Error('cliApp.follow requires a Runner scope.');
  let offset = initialSize;
  return effects.run(
    Effect.callback<number>((resume) => {
      let stopped = false;
      let stateTimer: ReturnType<typeof setInterval> | undefined;
      let reads = Promise.resolve();
      const drain = async (): Promise<void> => {
        const descriptor = await localFiles.open(record.logPath);
        try {
          const current = await descriptor.stat();
          if (current.size < offset) offset = 0;
          if (current.size === offset) return;
          const length = current.size - offset;
          const buffer = new Uint8Array(length);
          const { bytesRead } = await descriptor.read(buffer, 0, length, offset);
          if (bytesRead > 0)
            dependencies.stdout(new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(0, bytesRead)));
          offset += bytesRead;
        } finally {
          await descriptor.close();
        }
      };
      const report = (error: unknown): void => {
        if ((error as { code?: string }).code !== 'ENOENT') {
          dependencies.stderr(
            cliText('runner.cli.flushFailed', 'Runner {id} failed to flush its final log output: {error}', {
              id: record.id,
              error: String(error),
            }),
          );
        }
      };
      let unsubscribeSigint: (() => void) | undefined;
      const stopFollowing = (): void => {
        if (stopped) return;
        stopped = true;
        if (stateTimer !== undefined) clearInterval(stateTimer);
        unsubscribeSigint?.();
        unsubscribeSigint = undefined;
        reads = reads.then(() => drain()).catch(report);
        void reads.then(() => resume(Effect.succeed(0)));
      };
      unsubscribeSigint = host.hostProcess.onSignal?.('SIGINT', stopFollowing);
      if (stopped) {
        unsubscribeSigint?.();
        unsubscribeSigint = undefined;
        return;
      }
      stateTimer = setInterval(() => {
        if (!stopped) reads = reads.then(() => drain()).catch(report);
        void dependencies.registry.get(record.id).then((current) => {
          if (current?.state === COMPLETED_STATE) stopFollowing();
        });
      }, FOLLOW_INTERVAL_MS);
      return Effect.sync(() => {
        stopped = true;
        if (stateTimer !== undefined) clearInterval(stateTimer);
        unsubscribeSigint?.();
        unsubscribeSigint = undefined;
      });
    }),
  );
}

async function stopRecord(record: RunnerRecord, dependencies: CliDependencies, reason?: string): Promise<boolean> {
  return stopRunnerProcess(
    record,
    dependencies.launcher,
    dependencies.rmuxBackend,
    {
      registry: dependencies.registry,
      intent: { reason: STOPPED_REASON, terminationReason: 'user_stop', ...(reason ? { stopReason: reason } : {}) },
    },
    undefined,
    dependencies.platform,
  );
}
