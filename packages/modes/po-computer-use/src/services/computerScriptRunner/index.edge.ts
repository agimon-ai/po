import type { FileSystem, PoIpcWorkerService } from '@agimon-ai/po-core/platform';
import type { PoModuleLoaderService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { ComputerScriptRunnerOptions, ComputerScriptExecutor } from '../../types/computerScript';
import type { ComputerInvocation } from '../computerEffects';

export interface ComputerScriptRunnerHost {
  readonly path: Path.Path;
  readonly invocation?: ComputerInvocation;
  readonly workers?: PoIpcWorkerService;
  readonly fs?: FileSystem;
  readonly moduleLoader?: Pick<PoModuleLoaderService, 'resolve'>;
}

export class SessionScriptRunner {
  constructor(
    _options: ComputerScriptRunnerOptions,
    _environment: Readonly<Record<string, string | undefined>>,
    _host?: ComputerScriptRunnerHost,
  ) {}
  readonly execute: ComputerScriptExecutor['execute'] = async () => {
    throw new Error(
      'Computer script execution requires a desktop host. For web pages use po-browse; for workspace commands use po-runner when available.',
    );
  };
}

export class ComputerScriptRunner extends SessionScriptRunner {
  constructor(options: ComputerScriptRunnerOptions, host?: ComputerScriptRunnerHost) {
    super(options, {}, host);
  }
}
