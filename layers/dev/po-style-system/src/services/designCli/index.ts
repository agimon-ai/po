import { Command, CommanderError } from 'commander';

import manifest from '#design-manifest' with { type: 'json' };

import { createDesignOperations } from '../designOperations';
import type { DesignCliHost } from './type';

const DISCOVERY_COMMANDS = Object.freeze([
  'list-shared-components',
  'list-app-components',
  'get-css-classes',
  'list-themes',
  'get-ui-component',
]);
type Values = Record<string, string | undefined>;
function requiredOption(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(name + ' is required');
  return value;
}
function printJson(value: unknown, host: Pick<DesignCliHost, 'writeStdout'>): void {
  host.writeStdout(`${JSON.stringify(value, null, 2)}\n`);
}

function reportExitCode(status: 'ready' | 'not-ready' | 'incomplete'): number {
  return status === 'ready' ? 0 : status === 'not-ready' ? 1 : 2;
}

export function stripWorkspaceOptions(values: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (value === '--') return [...result, ...values.slice(index)];
    if (value === '--workspace' || value === '--workspace-root') {
      index += 1;
      continue;
    }
    if (value.startsWith('--workspace=') || value.startsWith('--workspace-root=')) continue;
    result.push(value);
  }
  return result;
}

async function runStructured(command: string, values: Values, workspace: string, host: DesignCliHost): Promise<number> {
  const operations = createDesignOperations({
    files: host.files,
    path: host.path,
    workspaceRoot: workspace,
    cwd: workspace,
    previews: host.createPreviews(workspace),
  });
  const signal = new AbortController().signal;
  if (command === 'metadata') {
    printJson(
      await operations.metadata(
        {
          storyPath: requiredOption(values.storyPath, '--story-path'),
          appPath: values.appPath,
        },
        signal,
      ),
      host,
    );
    return 0;
  }
  if (command === 'check') {
    const report = await operations.check(
      {
        targetPath: requiredOption(values.target, '--target'),
        reportPath: values.report,
      },
      signal,
    );
    printJson(report, host);
    return reportExitCode(report.status);
  }
  if (command === 'verify') {
    const result = await operations.verify({ reportPath: requiredOption(values.report, '--report') }, signal);
    printJson(result, host);
    return result.current && result.report.status === 'ready' ? 0 : 2;
  }
  if (command === 'preview') {
    const result = await operations.preview(
      {
        appPath: requiredOption(values.appPath, '--app-path'),
        storyPath: requiredOption(values.storyPath, '--story-path'),
        storyExport: requiredOption(values.storyExport, '--story-export'),
        theme: values.theme,
        outputPath: values.output,
      },
      signal,
    );
    if (result.outputPath === undefined) host.writeStdout(result.html ?? '');
    else
      printJson(
        {
          handle: result.handle,
          storyPath: result.storyPath,
          storyExport: result.storyExport,
          outputPath: result.outputPath,
        },
        host,
      );
    return 0;
  }
  throw new Error(`Unknown structured command '${command ?? ''}'.`);
}

export async function runDesignCli(argv: readonly string[], host: DesignCliHost): Promise<number> {
  const program = new Command('po-design')
    .alias('po-style-system')
    .description('Inspect components, check designs and preview stories.')
    .exitOverride()
    .configureOutput({ writeOut: (text) => host.writeStdout(text), writeErr: (text) => host.writeStderr(text) })
    .configureHelp({ showGlobalOptions: true })
    .version(manifest.version)
    .version(manifest.version, '-v')
    .addHelpText(
      'after',
      '\nExamples:\n  po-design check --target src --workspace .\n\nEnvironment:\n  No environment variables required.\n\nExit codes:\n  0 success, 1 not ready, 2 incomplete or stale, 3 error. Discovery returns the tooling exit code.',
    )
    .option('--workspace <path>', 'Select the workspace (default: current directory)')
    .option('--workspace-root <path>', 'Alias for --workspace');
  let code = 0;
  async function execute(values: Values, command: Command): Promise<void> {
    const options = program.opts<Values>();
    const workspace = await host.realpath(host.resolvePath(options.workspace ?? options.workspaceRoot ?? host.cwd()));
    code = DISCOVERY_COMMANDS.includes(command.name())
      ? await host.delegateDiscovery(stripWorkspaceOptions(argv), workspace)
      : await runStructured(command.name(), values, workspace, host);
  }
  program.commandsGroup('Discovery:');
  for (const name of DISCOVERY_COMMANDS) {
    program
      .command(name)
      .description('Forward options to po-style-system-tooling ' + name)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(execute);
  }
  program.commandsGroup('Design:');
  program
    .command('metadata')
    .alias('story-metadata')
    .description('Read story metadata as JSON')
    .requiredOption('--story-path <path>', 'Story file')
    .option('--app-path <path>', 'Application directory')
    .action(execute);
  program
    .command('check')
    .description('Check design readiness')
    .requiredOption('--target <path>', 'Design target')
    .option('--report <path>', 'Write the report here')
    .action(execute);
  program
    .command('verify')
    .description('Verify an existing readiness report')
    .requiredOption('--report <path>', 'Report to verify')
    .action(execute);
  program
    .command('preview')
    .description('Render a story as HTML')
    .requiredOption('--app-path <path>', 'Application directory')
    .requiredOption('--story-path <path>', 'Story file')
    .requiredOption('--story-export <name>', 'Story export')
    .option('--theme <name>', 'Theme to render')
    .option('--output <path>', 'Write HTML here instead of stdout')
    .action(execute);
  try {
    await program.parseAsync(argv.length ? argv : ['--help'], { from: 'user' });
    return code;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : 3;
    throw error;
  }
}
