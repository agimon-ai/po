export { initHelp } from './commands/init/help';
export { syncHelp } from './commands/sync/help';
export { doctorHelp } from './commands/doctor/help';
export { installPiHelp } from './commands/install-pi/help';
import { createProgram } from './program';
export { HARNESS_VERSION } from './version';

export function printHelp(): void {
  createProgram([], () => {}).outputHelp();
}
