import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { runGoal, type GoalInvocation } from '../goalEffects';
import { validateObjective } from '../parser';
import { savedGoalEffects, type SavedGoal, type SavedGoalsStore } from '../savedGoals';
import type { GoalAdminNamespaceOptions } from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const DECLARATIONS = `interface SavedGoal { name: string; objective: string }
declare const goalAdmin: {
  /** List the workspace's saved goal templates without changing them. */
  list(): Promise<SavedGoal[]>;
  /** Save a named goal template after the person approves. Main agent only. */
  add(input: { name: string; objective: string }): Promise<SavedGoal[]>;
  /** Remove a named goal template after the person approves. Main agent only. */
  remove(input: { name: string }): Promise<SavedGoal[]>;
};`;

function parseInput(input: unknown, add: boolean): { name: string; objective?: string } {
  if (
    typeof input !== 'object' ||
    input === null ||
    Array.isArray(input) ||
    !('name' in input) ||
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.trim().length > 60
  )
    throw new Error('Provide a saved goal name containing 1 to 60 characters.');
  const name = input.name.trim();
  if (!add) return { name };
  if (!('objective' in input) || typeof input.objective !== 'string')
    throw new Error('Provide a saved goal objective.');
  const error = validateObjective(input.objective.trim());
  if (error) throw new Error(error);
  return { name, objective: input.objective.trim() };
}

/** Help-only, JSON-safe administration of saved templates, not the active goal. */
export function createGoalAdminNamespace(
  options: GoalAdminNamespaceOptions,
  invocation?: GoalInvocation,
): PoCodemodeNamespace {
  const store = savedGoalEffects(options.store);
  const detach = (goals: SavedGoal[]): SavedGoal[] => JSON.parse(JSON.stringify(goals)) as SavedGoal[];
  const policy = (add: boolean): PoApprovalPolicy => ({
    requirement: 'human',
    resolve: async ([input]) => {
      options.assertAvailable();
      return [parseInput(input, add)];
    },
    describe: async (input) => {
      const value = parseInput(input, add);
      return {
        source: 'Goals',
        title: add ? 'Save a goal template' : 'Remove a saved goal template',
        summary: 'Changes saved goals in the workspace .po/goals.yaml. The active goal is unchanged.',
        details: [
          { label: 'Name', value: value.name },
          ...(value.objective === undefined ? [] : [{ label: 'Objective', value: value.objective }]),
        ],
      };
    },
  });
  return {
    name: 'goalAdmin',
    access: { caller: 'main', effect: 'write', members: { list: { effect: 'read' } } },
    summary:
      'Help mode only: list, add or remove saved goal templates. The person approves every write. Load codemode-how-to-goal-admin first.',
    declarations: DECLARATIONS,
    portable: true,
    approval: { add: policy(true), remove: policy(false) },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('goalAdmin belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = (write = false) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('This code-mode run is over.');
        options.assertAvailable();
        if (write && run.caller !== 'main') throw new Error('goalAdmin writes need the main agent.');
        if (write && !run.approvedCall) throw new Error('goalAdmin writes need person approval.');
      };
      const write = (input: unknown, add: boolean) =>
        runGoal(
          Effect.gen(function* () {
            check(true);
            const value = parseInput(input, add);
            const goals = yield* add
              ? store.add({ name: value.name, objective: value.objective! }, () => check(true))
              : store.remove({ name: value.name }, () => check(true));
            check(true);
            options.onChange(detach(goals));
            return detach(goals);
          }),
          invocation,
          run.signal,
        );
      return Object.assign(Object.create(null), {
        list: () =>
          runGoal(
            Effect.gen(function* () {
              check();
              const goals = yield* store.list();
              check();
              return detach(goals);
            }),
            invocation,
            run.signal,
          ),
        add: (input: unknown) => write(input, true),
        remove: (input: unknown) => write(input, false),
      });
    },
  };
}

/** Registers `goalAdmin` while Help mode is selected and code mode is bound; returns the stop. */
export function bindGoalAdmin(
  scope: Pick<PoServerScopeService, 'follow'>,
  host: PoHeadlessHostService,
  store: SavedGoalsStore,
  onChange: (goals: SavedGoal[]) => void,
  invocation?: GoalInvocation,
): () => void {
  return bindDeclaredNamespace(scope, host, PO_HELP_WHEN, (available) =>
    createGoalAdminNamespace(
      {
        sessionId: host.context.sessionId,
        store,
        onChange,
        assertAvailable() {
          host.assertActive('@agimon-ai/po-goal');
          if (!available()) throw new Error('goalAdmin needs the current Help mode session.');
        },
      },
      invocation,
    ),
  );
}

/**
 * Registers a mode namespace once with a declarative `when`. The registry turns it on only while the mode matches
 * and revokes previously bound members on OFF and OFF->ON through its activation generation.
 */
export function bindDeclaredNamespace(
  scope: Pick<PoServerScopeService, 'follow'>,
  host: PoHeadlessHostService,
  when: {
    readonly state: { readonly mode: string };
    readonly attribution: { readonly kind: 'mode'; readonly name: string };
  },
  create: (available: () => boolean) => PoCodemodeNamespace,
): () => void {
  return scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    let closed = false;
    const available = () => !closed && host.context.selection.state?.['mode']?.includes(when.state.mode) === true;
    const namespace = create(available);
    const registration = codemode.register('@agimon-ai/po-goal', {
      ...namespace,
      when,
    });
    return () => {
      closed = true;
      registration.dispose();
    };
  });
}
