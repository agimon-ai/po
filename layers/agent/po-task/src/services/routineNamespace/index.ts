import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import type { RoutineNamespaceOptions } from './type';

const DECLARATIONS = `interface RoutineInspection {
  applied: boolean;
  routines: readonly { id: string; objective: string; checks: readonly string[] }[];
  bindings: readonly { key: string; definition: string; subject: string; target: number; timezone: string }[];
  tasks: readonly { id: number; subject: string; status: string }[];
  progress: readonly string[];
}

declare const routine: {
  /** Pure read-only inspection of applied profile routines, planned bindings, tasks, and progress without reconciling. */
  inspect(): Promise<RoutineInspection>;
};`;

/** Strictly fork-readonly: hidden and un-callable for main sessions and ordinary children. */
export const ROUTINE_ACCESS: NonNullable<PoCodemodeNamespace['access']> = {
  caller: 'fork-readonly',
  childScope: 'session-only',
  effect: 'read',
  members: {
    inspect: { caller: 'fork-readonly', effect: 'read', forkReadonly: true },
  },
};

/** Read-only routine inspection namespace exposed exclusively to host-stamped `fork-readonly` evaluators. */
export function createRoutineNamespace(options: RoutineNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'routine',
    portable: true,
    access: ROUTINE_ACCESS,
    summary:
      'Read-only routine inspection for private evaluation forks: routine.inspect() returns applied routines, planned bindings, tasks, and progress without reconciling.',
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Routine namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = (): void => {
        run.signal.throwIfAborted();
        if (options.signal?.aborted) throw new Error('Routine session is unavailable.');
        if (disposed) throw new Error('Routine namespace run is disposed.');
        options.assertAvailable();
      };
      const members: Record<string, unknown> = Object.create(null);
      if ((run.caller as string) !== 'fork-readonly') return members;
      members.inspect = async (): Promise<unknown> => {
        assertAvailable();
        const view = await options.inspect();
        assertAvailable();
        return JSON.parse(JSON.stringify(view));
      };
      return members;
    },
  };
}
