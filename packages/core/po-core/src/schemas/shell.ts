import type { Effect } from 'effect';

import { defineServiceContract } from './serverScope';

export const PO_SHELL_VARIABLES_SERVICE = 'po/shell-variables';
export const PO_SUPERVISED_SHELL_SERVICE = 'po/supervised-shell';

/** Non-secret selection token for fencing shell and script work across switches. */
export interface PoShellEnvironmentBinding {
  readonly profileId: string;
  readonly generation: number;
}

/** Atomic selection token and non-secret variable overlay read from one transaction. */
export interface PoShellVariablesSnapshot extends PoShellEnvironmentBinding {
  readonly variables: Readonly<Record<string, string>>;
}

/** Optional profile overlay for newly launched commands, not the host environment. */
export interface PoShellVariables {
  variables(): Effect.Effect<Readonly<Record<string, string>>, Error>;
  /** Read the active profile id and generation without variable values or secrets. */
  binding?(): Effect.Effect<PoShellEnvironmentBinding, Error>;
  /** Read the active profile id, generation, and non-secret variables atomically. */
  snapshot?(): Effect.Effect<PoShellVariablesSnapshot, Error>;
}

export const PO_SHELL_VARIABLES_CONTRACT = defineServiceContract<PoShellVariables>()(PO_SHELL_VARIABLES_SERVICE, {
  scope: 'session',
  description: 'Read the active profile’s non-secret variables at command launch.',
});

/** Runner owns promoted processes beyond the lifetime of the calling script. */
export interface PoSupervisedShell {
  run(
    command: string,
    signal: AbortSignal,
    /** Trusted script-admission binding, never supplied by the script itself. */
    expectedBinding?: PoShellEnvironmentBinding,
  ): Promise<
    | {
        kind: 'completed';
        output: string;
        exitCode: number | null;
        /** Durable full log for the completed command, when the runner kept one. */
        logPath?: string;
      }
    | { kind: 'promoted'; id: string; logPath: string }
  >;
}

export const PO_SUPERVISED_SHELL_CONTRACT = defineServiceContract<PoSupervisedShell>()(PO_SUPERVISED_SHELL_SERVICE, {
  scope: 'session',
  description: 'Run a shell command with Runner foreground promotion.',
});
