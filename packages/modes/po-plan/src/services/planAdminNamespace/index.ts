import { PoConfigConflictError } from '@agimon-ai/po-config';
import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import type { PlanModeScope } from '../../types/planModes';
import { planCause, planRefusal, runPlan, type PlanInvocation } from '../planEffects';
import { modePrograms, validatePlanModeDefinition } from '../planModes';
import type { PlanModes, PlanModesRuntime } from '../planModes/type';
import type { PlanAdminNamespaceOptions } from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const DECLARATIONS = `interface PlanModeEntry {
  id: string;
  label: string;
  description?: string;
  brief: string;
  /** Where it comes from. Global modes come from the person's Global settings and are edited there, not here. */
  scope: 'global' | 'host' | 'workspace';
  /** A workspace mode replacing a host or global mode with the same id. */
  overridesHost: boolean;
}
interface PlanModesView {
  /** What this session's picker offers after normal, at most 30: global, then host, then workspace, a later layer winning. */
  modes: PlanModeEntry[];
  host: { file: string; modes: Record<string, { label: string; description?: string; brief: string }> };
  workspace?: { file: string; modes: Record<string, { label: string; description?: string; brief: string }> };
  /** Ids past the 30-mode cap, not offered. */
  hidden: string[];
  /** A file could not be read; modes is the last good list. */
  error?: string;
}
interface PlanModeChange { scope: 'host' | 'workspace'; id: string }
declare const planAdmin: {
  /** The custom plan modes this session sees, with where each comes from. */
  list(): Promise<PlanModesView>;
  /** One mode as this session sees it, or null. */
  read(input: { id: string }): Promise<PlanModeEntry | null>;
  /**
   * Create or replace a mode in the host or workspace config after the host owner approves. Main agent only.
   * id: lowercase letters, digits and dashes, not normal. label 48, description 240 characters; brief 8 KB.
   */
  save(input: PlanModeChange & { label: string; description?: string; brief: string }): Promise<{ view: PlanModesView; active: boolean }>;
  /** Remove a mode from one file after the host owner approves. Removing a workspace override brings the host mode back. Main agent only. */
  remove(input: PlanModeChange): Promise<{ view: PlanModesView; active: boolean }>;
  /** Reread both files after a hand edit and update every open Plan picker. */
  reload(): Promise<PlanModesView>;
};`;

const NOTHING_CHANGED = 'Nothing was changed.';

interface Pinned {
  readonly action: 'save' | 'remove';
  readonly scope: PlanModeScope;
  readonly id: string;
  readonly label?: string;
  readonly description?: string;
  readonly brief?: string;
  /** The file hash the person reviewed; a write against any other file is refused. */
  readonly expectedHash: string;
  readonly replaces?: { readonly label: string; readonly description?: string; readonly brief: string };
}

function record(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error(`planAdmin expects an object. ${NOTHING_CHANGED}`);
  return input as Record<string, unknown>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`Give ${name} as text. ${NOTHING_CHANGED}`);
  return value;
}

function scopeOf(value: unknown): PlanModeScope {
  if (value !== 'host' && value !== 'workspace') throw new Error(`Give scope as host or workspace. ${NOTHING_CHANGED}`);
  return value;
}

const detach = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Help-only administration of custom plan modes. Reads run for the Help agent; every write asks the host owner. */
export function createPlanAdminNamespace(options: PlanAdminNamespaceOptions): PoCodemodeNamespace {
  const { runtime } = options;
  const modes = () => modePrograms(options.service());

  /** Reads the file now, so the person reviews what is on disk and the replay can prove nothing moved. */
  const pin = Effect.fnUntraced(function* (input: unknown, action: Pinned['action']) {
    options.assertAvailable();
    const args = record(input);
    const scope = scopeOf(args.scope);
    const id = text(args.id, 'id');
    const view = yield* modes().reload(runtime, scope);
    options.assertAvailable();
    const layer = scope === 'host' ? view.host : view.workspace;
    if (!layer) throw new Error(`This session has no workspace config. ${NOTHING_CHANGED}`);
    if (view.error) throw new Error(`The plan modes could not be read: ${view.error}. ${NOTHING_CHANGED}`);
    const replaces = layer.modes[id];
    if (action === 'remove') {
      if (!replaces) throw new Error(`There is no ${scope} plan mode named '${id}'. ${NOTHING_CHANGED}`);
      return { action, scope, id, expectedHash: layer.hash, replaces };
    }
    const description = args.description === undefined ? undefined : text(args.description, 'description');
    const label = text(args.label, 'label');
    const brief = text(args.brief, 'brief');
    // Refused before the owner is asked, not after they approve something the file would reject.
    validatePlanModeDefinition(id, { label, ...(description?.trim() ? { description } : {}), brief }, layer.file);
    return {
      action,
      scope,
      id,
      label,
      ...(description?.trim() ? { description } : {}),
      brief,
      expectedHash: layer.hash,
      ...(replaces ? { replaces } : {}),
    };
  });

  const policy = (action: Pinned['action']): PoApprovalPolicy => ({
    requirement: 'human',
    ownerOnly: true,
    applies: (_input, context) => {
      if (context?.delegated) throw new Error(`planAdmin writes need the main agent. ${NOTHING_CHANGED}`);
      return true;
    },
    resolve: ([input]) =>
      runPlan(
        Effect.map(pin(input, action), (value) => [value]),
        options.invocation,
      ),
    describe: async (_input, context) => {
      const pinned = context?.arguments?.[0] as Pinned;
      const file = pinned.scope === 'host' ? 'config.yaml' : '.po/config.yaml';
      const reach =
        pinned.scope === 'host'
          ? 'Every session on this host can pick it in Plan mode.'
          : "Sessions in this workspace can pick it in Plan mode. Its brief is read from the repository's .po/config.yaml.";
      const content = [
        ...(pinned.brief === undefined ? [] : [`Brief\n\n${pinned.brief}`]),
        ...(pinned.replaces
          ? [`${pinned.action === 'remove' ? 'Removed' : 'Replaced'} brief\n\n${pinned.replaces.brief}`]
          : []),
      ].join('\n\n');
      if (content.length > PO_APPROVAL_TEXT_LIMITS.content)
        throw new Error(`The brief is too long to show. ${NOTHING_CHANGED}`);
      return {
        source: 'Plan modes',
        title: // safety-cap: approval dialog title length bound
          `${pinned.action === 'remove' ? 'Remove' : pinned.replaces ? 'Replace' : 'Add'} plan mode: ${pinned.id}`.slice(
            0,
            PO_APPROVAL_TEXT_LIMITS.title,
          ),
        summary:
          pinned.action === 'remove'
            ? `Removes this mode from the ${pinned.scope} ${file}. A session using it plans as normal afterwards.${pinned.scope === 'workspace' ? ' A host mode with the same id comes back.' : ''}`
            : `${reach} Plan mode stays read-only and still asks you before implementation.`,
        details: [
          { label: 'Scope', value: pinned.scope },
          { label: 'File', value: file },
          { label: 'Id', value: pinned.id },
          ...(pinned.label === undefined ? [] : [{ label: 'Label', value: pinned.label }]),
          ...(pinned.description === undefined ? [] : [{ label: 'Description', value: pinned.description }]),
        ],
        ...(content ? { content } : {}),
      };
    },
  });

  return {
    name: 'planAdmin',
    summary:
      'Help mode only: list, add, change or remove custom plan modes in host or workspace config. The host owner approves every write. Load codemode-how-to-plan-admin first.',
    declarations: DECLARATIONS,
    portable: true,
    approval: { save: policy('save'), remove: policy('remove') },
    bind(run: PoCodemodeRun) {
      if (run.sessionId !== options.sessionId) throw new Error('planAdmin belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = (write = false) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('This code-mode run is over.');
        options.assertAvailable();
        if (!write) return;
        if (run.caller !== 'main') throw new Error(`planAdmin writes need the main agent. ${NOTHING_CHANGED}`);
        if (run.background || run.interaction === 'unattended')
          throw new Error(`planAdmin writes need a foreground run the owner can answer. ${NOTHING_CHANGED}`);
        if (!run.approvedCall) throw new Error(`planAdmin writes need the host owner's approval. ${NOTHING_CHANGED}`);
      };
      const invoke = <A, E>(program: Effect.Effect<A, E>) => runPlan(program, options.invocation, run.signal);
      const write = Effect.fnUntraced(function* (input: unknown, action: Pinned['action']) {
        check(true);
        const pinned = record(input) as unknown as Pinned;
        if (pinned.action !== action || typeof pinned.expectedHash !== 'string')
          throw new Error(`This call does not match what the owner approved. ${NOTHING_CHANGED}`);
        const operation =
          action === 'save'
            ? modes().save(runtime, {
                scope: scopeOf(pinned.scope),
                id: text(pinned.id, 'id'),
                definition: {
                  label: text(pinned.label, 'label'),
                  ...(pinned.description ? { description: text(pinned.description, 'description') } : {}),
                  brief: text(pinned.brief, 'brief'),
                },
                expectedHash: pinned.expectedHash,
              })
            : modes().remove(runtime, {
                scope: scopeOf(pinned.scope),
                id: text(pinned.id, 'id'),
                expectedHash: pinned.expectedHash,
              });
        const result = yield* operation.pipe(
          Effect.mapError((error) =>
            planCause(error) instanceof PoConfigConflictError
              ? planRefusal(`The config changed after the owner approved. ${NOTHING_CHANGED} Ask again.`, {
                  cause: planCause(error),
                })
              : error,
          ),
        );
        check();
        return detach(result);
      });
      return Object.assign(Object.create(null), {
        list: async () => {
          check();
          const view = await invoke(modes().view(runtime));
          check();
          return detach(view);
        },
        read: async (input: unknown) => {
          check();
          const id = text(record(input).id, 'id');
          const view = await invoke(modes().view(runtime));
          check();
          return detach(view.modes.find((mode) => mode.id === id) ?? null);
        },
        save: (input: unknown) => invoke(write(input, 'save')),
        remove: (input: unknown) => invoke(write(input, 'remove')),
        reload: async () => {
          check();
          const view = await invoke(modes().reload(runtime));
          check();
          return detach(view);
        },
      });
    },
  };
}

/**
 * Registers `planAdmin` once with a declarative Help `when`. The registry turns it on only while Help mode
 * matches and revokes old bindings on OFF and OFF->ON.
 */
export function bindPlanAdmin(
  host: PoHeadlessHostService,
  modes: { readonly service: () => PlanModes; readonly runtime: PlanModesRuntime },
  invocation?: PlanInvocation,
): (scope: Pick<PoServerScopeService, 'follow'>) => () => void {
  return (scope) =>
    scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      let closed = false;
      const helpActive = () => host.context.selection.state?.['mode']?.includes(PO_HELP_WHEN.state['mode']) === true;
      const registration = codemode.register('@agimon-ai/po-plan', {
        ...createPlanAdminNamespace({
          sessionId: host.context.sessionId,
          ...modes,
          invocation,
          assertAvailable() {
            host.assertActive('@agimon-ai/po-plan');
            if (closed || !helpActive()) throw new Error('planAdmin needs the current Help mode session.');
          },
        }),
        when: PO_HELP_WHEN,
        // reload refreshes every open Plan picker, not just this session.
        access: { caller: 'main', effect: 'write', members: { list: { effect: 'read' }, read: { effect: 'read' } } },
      });
      return () => {
        closed = true;
        registration.dispose();
      };
    });
}
