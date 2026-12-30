import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import { createCommand } from './createCommand.js';
import { doctorCommand } from './doctorCommand.js';
import { expandCommand } from './expandCommand.js';
import { initCommand } from './initCommand.js';
import { installCommand } from './installCommand.js';
import { planCommand } from './planCommand.js';
import { profilesCommand } from './profilesCommand.js';
import { reapplyCommand } from './reapplyCommand.js';
import { removeCommand } from './removeCommand.js';
import { statusCommand } from './statusCommand.js';

export { createCommand } from './createCommand.js';
export { doctorCommand } from './doctorCommand.js';
export { expandCommand } from './expandCommand.js';
export { initCommand } from './initCommand.js';
export { installCommand } from './installCommand.js';
export { planCommand } from './planCommand.js';
export { profilesCommand } from './profilesCommand.js';
export { reapplyCommand } from './reapplyCommand.js';
export { removeCommand } from './removeCommand.js';
export { statusCommand } from './statusCommand.js';

const COMMANDS = [
  initCommand,
  profilesCommand,
  planCommand,
  createCommand,
  statusCommand,
  expandCommand,
  reapplyCommand,
  installCommand,
  removeCommand,
  doctorCommand,
];

export interface CommandHost {
  readonly cwd?: () => string;
  readonly setExitCode?: (code: number) => void;
}

export function buildProgram(engine: SparoEngine, logger: Logger, version: string, host?: CommandHost): Command {
  const program = new Command('sparo').description('Sparse Git worktrees').version(version).showHelpAfterError();
  for (const command of COMMANDS) program.addCommand(command(engine, logger, host));
  return program;
}
