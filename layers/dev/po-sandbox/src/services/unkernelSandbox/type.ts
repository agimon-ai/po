import type { SystemSandboxOptions } from '../systemSandbox/type';

export interface UnkernelSandboxOptions extends SystemSandboxOptions {
  /** The built `bin/unkernelRunner.mjs`, which must sit inside the Po install root. */
  runnerEntry(): Promise<string>;
}
