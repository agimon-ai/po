import type { Task, TaskDocument } from '../../models/task';
import type { CoverageHook } from '../taskService/type';
export interface TimeboxWakeOptions {
  coverage?: CoverageHook;
  /** This session's tasks now; empty while the session is inactive. */
  tasks: () => readonly Task[];
  /** Optional full task document reader (carrying `routineCoverage`). */
  document?: () => TaskDocument | undefined;
  /** Optional ready applied profile key (`${profileName}:${playbookHash}`). */
  profileKey?: () => string | undefined;
}
