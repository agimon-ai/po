import type { PoAsyncContextService } from '@agimon-ai/po-contract';

import {
  PO_LOAD_SKILL_TOOL,
  PO_EXTENSIONS_STATE,
  PO_EXTENSIONS_OWNER,
  PO_SEARCH_SKILLS_TOOL,
  type PoHeadlessCondition,
  type PoHeadlessSelection,
  type PoHeadlessHostService,
  type PoHeadlessSelectionChange,
  type SessionSwitchCoordinator,
  type SessionSwitchFence,
  type SessionSwitchValues,
  type PoHeadlessTool,
  type PoHeadlessToolRestriction,
} from '../../../exports/headless';
import { type PoServerBundleEntry } from '../../../exports/serverPlugin';
import type { PoCodemodeEffect, PoOutputDescriptor } from '../../../schemas/codemode';
import { observe } from '../../../services/serverTelemetry';
import { selectionOwner, type SelectionRequest } from '../../../services/sessionSwitch/type';
import type { HeadlessHostOptions, ResolvedHeadlessResource } from '../types/headlessHost';
import { createSelectionCommand } from './selectionCommand';

/** A contribution and the package that made it; `generation` tells two live generations of one package apart. */
export type Owned<T> = { source: string; value: T; generation?: number };

/**
 * Keeps only each package's newest live generation. During a two-phase swap the next generation registers beside
 * the previous one; this switches every slot to it in one apply, so no hook or activity runs twice.
 */
export function newestGenerations<T>(entries: readonly Owned<T>[]): readonly Owned<T>[] {
  const newest = new Map<string, number>();
  for (const { source, generation } of entries)
    if (generation !== undefined && generation > (newest.get(source) ?? -1)) newest.set(source, generation);
  if (newest.size === 0) return entries;
  return entries.filter(({ source, generation }) => generation === undefined || generation === newest.get(source));
}
export type StopActivity = () => void | Promise<void>;

export const RETIRED_STATE_KEY = 'minor-mode'; // retired-name
export const RETIRED_STATE_KEY_MESSAGE = "state key 'minor-mode' was renamed to 'mode'."; // retired-name
export const INLINE_DECISION_HOOK_EVENTS = new Set<string>([
  'tool_call',
  'tool_result',
  'context',
  'before_agent_start',
  'before_provider_request',
  'operation_before',
  'input',
  'session_before_compact',
  'session_before_fork',
  'session_before_switch',
  'session_before_tree',
]);

export const ALWAYS_SERIAL_HOOK_EVENTS = new Set<string>([
  ...INLINE_DECISION_HOOK_EVENTS,
  'session_start',
  'operation_after',
]);

export function isSerialHookEvent(event: string): boolean {
  return ALWAYS_SERIAL_HOOK_EVENTS.has(event);
}

export function isBestEffortHookEligible(event: string): boolean {
  return !INLINE_DECISION_HOOK_EVENTS.has(event);
}

export function isBlockingPolicyHookEligible(event: string): boolean {
  return event === 'operation_before';
}

export function isObjectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}

/** Refuses gate vocabulary from before the preset and mode rename, which would otherwise never match. */
export function assertCurrentWhen(packageName: string, value: unknown): void {
  const when = isObjectValue(value) ? value.when : undefined;
  if (isObjectValue(when) && isObjectValue(when.state) && Object.hasOwn(when.state, RETIRED_STATE_KEY)) {
    throw new Error(`${packageName}: ${RETIRED_STATE_KEY_MESSAGE}`);
  }
  const attribution = isObjectValue(when) ? when.attribution : undefined;
  if (!isObjectValue(attribution)) return;
  const retiredKind = attribution.kind === 'major' || attribution.kind === 'minor'; // retired-name
  if (!retiredKind && !Object.hasOwn(attribution, 'mode')) return;
  throw new Error(
    `${packageName}: attribution kind 'minor' was renamed to 'mode', and attribution.mode to name.`, // retired-name
  );
}
export function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function sameValues(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function sameSelection(left: PoHeadlessSelection, right: PoHeadlessSelection): boolean {
  return (
    left.preset === right.preset &&
    left.profile === right.profile &&
    sameStrings(left.activeLayers, right.activeLayers) &&
    sameStrings(left.extraLayers ?? [], right.extraLayers ?? []) &&
    sameStrings(left.domains, right.domains) &&
    JSON.stringify(left.state ?? {}) === JSON.stringify(right.state ?? {})
  );
}

/**
 * Maps one typed headless resource to the exact skill shape installed in AgentHarness.
 *
 * Prefers the resource's own `description` and `path`. The fallbacks below are what
 * every skill used to get, and they are only good enough for explicit invocation,
 * which matches on name: `po-headless://` is not a path any tool can open, and
 * "Headless skill from <source>" gives the model nothing to select on. A skill is
 * only advertised in the prompt once it carries a real path.
 */
export function headlessHarnessSkill(resource: ResolvedHeadlessResource) {
  return {
    name: resource.name,
    description: resource.description ?? `Headless skill from ${resource.source}`,
    content: resource.text,
    filePath: resource.path ?? `po-headless://${resource.source}/${resource.name}`,
  };
}

export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A direct tool's declared effect, else `'read'` when its annotations promise read-only. */
export function toolEffect(tool: Pick<PoHeadlessTool, 'effect' | 'annotations'>): PoCodemodeEffect | undefined {
  return tool.effect ?? (tool.annotations?.readOnlyHint === true ? 'read' : undefined);
}

/** Host-owned `effect`/`outputs` for a direct tool's operation call. */
export function toolEffectFields(tool: Pick<PoHeadlessTool, 'effect' | 'annotations' | 'outputs'>): {
  effect?: PoCodemodeEffect;
  outputs?: readonly PoOutputDescriptor[];
} {
  const effect = toolEffect(tool);
  return {
    ...(effect === undefined ? {} : { effect }),
    ...(tool.outputs === undefined ? {} : { outputs: tool.outputs }),
  };
}

/** Whether a condition matches a selection and its active packages. */
export function matchesCondition(
  when: PoHeadlessCondition | undefined,
  selection: PoHeadlessSelection,
  sources: ReadonlySet<string>,
): boolean {
  return (
    Object.entries(when?.state ?? {}).every(([key, value]) => selection.state?.[key]?.includes(value)) &&
    (when?.domain === undefined || selection.domains.includes(when.domain)) &&
    (when?.domains === undefined || when.domains.some((domain) => selection.domains.includes(domain))) &&
    (when?.packages === undefined || when.packages.every((name) => sources.has(name)))
  );
}

/** Whether one active restriction admits a tool by name, surface and resolved effect. */
export function restrictionAdmits(
  restriction: PoHeadlessToolRestriction,
  name: string,
  surface: 'local' | 'mcp',
  effect: PoCodemodeEffect | undefined,
): boolean {
  return (
    (surface === 'mcp' && restriction.localOnly === true) ||
    ((restriction.allowedTools === undefined || restriction.allowedTools.includes(name)) &&
      !restriction.excludedTools?.includes(name) &&
      (effect === undefined || restriction.effects === undefined || restriction.effects.includes(effect)))
  );
}

export const FLAT_SKILL_LIMIT = 20;
export const RESOURCE_READ_ATTEMPTS = 5;

export function uniqueSkills(resources: readonly ResolvedHeadlessResource[]): readonly ResolvedHeadlessResource[] {
  return resources.filter(
    (skill, index, all) =>
      skill.kind === 'skill' &&
      all.findLastIndex((entry) => entry.kind === 'skill' && entry.name === skill.name) === index,
  );
}

/** The searchable catalog. Pinned skills are listed in the system prompt instead. */
export function activeSkills(resources: readonly ResolvedHeadlessResource[]): readonly ResolvedHeadlessResource[] {
  return uniqueSkills(resources).filter((skill) => skill.pinned !== true);
}

/** Exactly the summaries emitted in the system prompt, also used for context billing. */
export function systemPromptSkills(resources: readonly ResolvedHeadlessResource[], hasLoader: boolean) {
  return uniqueSkills(resources).filter((skill) => skill.path !== undefined && (!hasLoader || skill.pinned === true));
}

/** Skill discovery prose follows the applied catalog, including selection changes. */
export function describeSkillTool(
  tool: Pick<PoHeadlessTool, 'name' | 'description'>,
  resources: readonly ResolvedHeadlessResource[],
): string {
  if (tool.name !== PO_LOAD_SKILL_TOOL && tool.name !== PO_SEARCH_SKILLS_TOOL) return tool.description;
  const listed = activeSkills(resources);
  if (tool.name === PO_LOAD_SKILL_TOOL && listed.length > FLAT_SKILL_LIMIT)
    return `${tool.description}\nUse ${PO_SEARCH_SKILLS_TOOL} to find available skill names.`;
  if (listed.length === 0) return tool.description;
  return [
    tool.description,
    '',
    '<available_skills>',
    ...listed.flatMap((skill) =>
      tool.name === PO_SEARCH_SKILLS_TOOL
        ? [`  <name>${escapeXml(skill.name)}</name>`]
        : [
            '  <skill>',
            `    <name>${escapeXml(skill.name)}</name>`,
            `    <description>${escapeXml(headlessHarnessSkill(skill).description)}</description>`,
            '  </skill>',
          ],
    ),
    '</available_skills>',
  ].join('\n');
}

/** The package a `forOwner` view calls for, and where that view's registrations are owned. */
export interface HeadlessCaller {
  readonly owner: PoServerBundleEntry;
  readonly own: (cleanup: () => void) => void;
  /**
   * Rises with each `forOwner` view, so the next generation of a package is told apart from the previous one
   * while both are registered during a two-phase swap.
   */
  readonly generation: number;
}

export function selectionPatch(
  change: PoHeadlessSelectionChange,
  requested: PoHeadlessSelection,
  owner: string | undefined,
): Partial<PoHeadlessSelection> {
  if (change.axis === 'preset') return { preset: change.preset };
  if (change.axis === 'domains') return { domains: change.domains };
  if (change.axis === 'profile') return { profile: change.profile };
  if (change.axis === 'state') {
    if (change.key === RETIRED_STATE_KEY) throw new Error(RETIRED_STATE_KEY_MESSAGE);
    // Approved layers load code, so only the package that asks the person may record them.
    if (change.key === PO_EXTENSIONS_STATE && owner !== PO_EXTENSIONS_OWNER)
      throw new Error(`Only ${PO_EXTENSIONS_OWNER} may change approved extension layers.`);
    return { state: { ...requested.state, [change.key]: [...change.values] } };
  }
  // An untyped plugin can still send an axis this union no longer has.
  const axis = String((change as { axis: unknown }).axis);
  const renamed = axis === 'majorMode' ? ' The axis was renamed to "preset".' : ''; // retired-name
  throw new Error(`Unknown selection axis "${axis}".${renamed}`);
}

export function switchSelection(live: PoHeadlessSelection, final: SessionSwitchValues): PoHeadlessSelection {
  return {
    ...live,
    preset: final.preset?.[0] ?? live.preset,
    domains: final.domains ?? live.domains,
    profile: final.profile ? final.profile[0] : live.profile,
    state: final.mode ? { ...live.state, mode: final.mode } : live.state,
  };
}

/** Only explicit operator changes enter this path. Startup, defaults and restoration use select directly. */
export async function scheduleSelectionSwitch(
  host: HeadlessHostOptions,
  change: PoHeadlessSelectionChange,
  owner: string | undefined,
  options: Parameters<PoHeadlessHostService['changeSelection']>[1],
  assertActive: () => void,
  apply: (next: PoHeadlessSelectionChange, batch?: SessionSwitchValues) => Promise<void>,
  current: () => PoHeadlessSelection,
  rollback: (previous: PoHeadlessSelection) => Promise<void>,
): Promise<void> {
  const schedule = (next: PoHeadlessSelectionChange, batch?: SessionSwitchValues) => {
    const write = (change: PoHeadlessSelectionChange) => apply(change, batch);
    return host.scheduleSelection?.(next, write, options) ?? write(next);
  };
  const coordinator = host.settingsSwitch?.();
  if (!coordinator && options?.requestId) throw new Error('Switching unavailable.');
  if (!coordinator || (change.axis === 'state' && change.key !== 'mode')) return schedule(change);
  const next = structuredClone(change);
  const previous = current();
  // The domain provider submits a person's full set, even through a forOwner view.
  const patch =
    owner !== undefined && (next.axis === 'state' || (next.axis === 'domains' && owner !== '@agimon-ai/po-domain'));
  const commit = async (signal?: AbortSignal, _target?: SessionSwitchValues, fence?: SessionSwitchFence) => {
    signal?.throwIfAborted();
    const live = current();
    const delta = (base: readonly string[], desired: readonly string[], applied: readonly string[]) =>
      sameStrings(base, applied)
        ? desired
        : [
            ...new Set([
              ...applied.filter((item) => !base.includes(item) || desired.includes(item)),
              ...desired.filter((item) => !base.includes(item)),
            ]),
          ];
    const rebased =
      patch && next.axis === 'domains'
        ? { ...next, domains: delta(previous.domains, next.domains, live.domains) }
        : patch && next.axis === 'state'
          ? { ...next, values: delta(previous.state?.['mode'] ?? [], next.values, live.state?.['mode'] ?? []) }
          : next;
    host.validateSwitch?.({ ...live, ...selectionPatch(rebased, live, owner) }, rebased);
    if (fence && !fence.current()) throw new Error('Selection switch expired.');
    if (!_target || Object.keys(_target).length) await schedule(rebased, _target);
    if (fence && !fence.current()) throw new Error('Selection switch expired.');
    await options?.afterApply?.();
  };
  if (coordinator.isApplying()) {
    const live = current();
    try {
      return await commit();
    } catch (error) {
      await rollback(live);
      throw toError(error);
    }
  }
  const axis = next.axis === 'state' ? 'mode' : next.axis;
  const target = { ...previous, ...selectionPatch(next, previous, owner) };
  const values = (selection: PoHeadlessSelection): readonly string[] => {
    if (axis === 'mode') return selection.state?.['mode'] ?? [];
    if (axis === 'domains') return selection.domains;
    if (axis === 'preset') return [selection.preset];
    return selection.profile === undefined ? [] : [selection.profile];
  };
  const before = values(previous);
  const after = values(target);
  if (
    !Array.isArray(after) ||
    after.some((value) => typeof value !== 'string' || !value.trim()) ||
    new Set(after).size !== after.length
  )
    throw new Error('Invalid selection.');
  // An explicit None still clears a saved profile that failed to load. A no-op while a switch is active
  // still goes through the coordinator, so a cancel-out (Plan off then on) collapses to unchanged.
  if (sameStrings(before, after) && coordinator.hasActive?.() !== true && !options?.requestId) return schedule(next);
  let resolved: { key: string; selection: PoHeadlessSelection } | undefined;
  const request: SelectionRequest = {
    [selectionOwner]: {
      host,
      async resolve(final) {
        const composite = switchSelection(current(), final);
        const key = JSON.stringify(composite);
        const selection = (await host.resolveSelection?.(structuredClone(composite))) ?? composite;
        if (resolved?.key === key && !sameSelection(selection, resolved.selection))
          throw new Error('Selection target changed during switch.');
        resolved = { key, selection };
      },
    },
    requestId: options?.requestId,
    from: { [axis]: before },
    to: { [axis]: after },
    ops: {
      [axis]: patch
        ? {
            kind: 'patch',
            add: after.filter((item) => !before.includes(item)),
            remove: before.filter((item) => !after.includes(item)),
          }
        : { kind: 'set', values: [...after] },
    },
    authority: owner ?? 'session.selection',
    validate: async (final = { [axis]: after }, signal) => {
      const live = current();
      const composite = switchSelection(live, final);
      assertActive();
      host.validateSwitch?.(composite, next);
      await options?.validate?.(signal);
    },
    snapshot: async () => {
      const saved = structuredClone(current());
      const restore = next.axis === 'profile' ? host.snapshotProfile?.() : undefined;
      return async () => {
        restore?.();
        await rollback(saved);
      };
    },
    rollback: async (restore) => (restore as () => Promise<void>)(),
    apply: commit,
  };
  const admission = await coordinator.request(request);
  options?.onAdmission?.(admission);
  if (admission.status === 'accepted') options?.onAccepted?.(admission);
}

/** Correlate a catalog action with the request made by its owner, including owners
 * that submit additional settings together. Never carry the pick into apply or retry. */
export function createModeSwitchView(asyncContext: PoAsyncContextService | undefined) {
  type Intent = Parameters<NonNullable<SessionSwitchCoordinator['withModePick']>>[0];
  const command = createSelectionCommand<Intent | undefined>(asyncContext);
  // Catalog owners reject overlapping actions. Serialize just admission per mode,
  // never the switch settlement or any other mode's owner.
  const admitting = new Map<string, Promise<unknown>>();
  return (service: SessionSwitchCoordinator | undefined): SessionSwitchCoordinator | undefined => {
    if (!service) return;
    return {
      ...service,
      async withModePick(intent, run) {
        const invoke = () => command.run(intent, run);
        const previous = admitting.get(intent.id) ?? Promise.resolve();
        const result = previous.then(invoke, invoke);
        admitting.set(intent.id, result);
        try {
          return await result;
        } finally {
          if (admitting.get(intent.id) === result) admitting.delete(intent.id);
        }
      },
      hasActive: () => !!command.current() || service.hasActive?.() === true,
      async request(change) {
        const pick = command.current();
        if (!pick || !change.to.mode || change.approvedPlan) return service.request(change);
        if (change.to.mode.includes(pick.id) !== pick.enabled) throw new Error('Unexpected mode target.');
        // The catalog's action timeout covers admission. Ownership after that belongs
        // to the session, not the originating HTTP request. Approval requests are excluded above.
        change.signal?.throwIfAborted();
        const admission = await command.run(undefined, () =>
          service.request({
            ...change,
            signal: undefined,
            requestId: pick.requestId,
            requiresMode: pick.id,
            irreversible: true,
            ops: {
              ...change.ops,
              mode: pick.enabled ? { kind: 'patch', add: [pick.id] } : { kind: 'patch', remove: [pick.id] },
            },
          }),
        );
        pick.onAdmission(admission);
        return admission;
      },
    };
  };
}

export function selectionTiming(
  onStep: HeadlessHostOptions['onSelectionStep'],
  revision: number,
  patch: Partial<PoHeadlessSelection>,
  refreshed: readonly string[],
  batch?: { slots: ReadonlySet<string>; count: number; repeat: number },
) {
  const dirty =
    onStep &&
    ((batch && [...batch.slots].join(',')) ??
      ['preset', 'domains', 'profile', 'state', 'activeLayers', 'extraLayers']
        .filter((axis) => Object.hasOwn(patch, axis) || refreshed.some((item) => item === axis))
        .join(','));
  const report =
    onStep &&
    ((phase: string, durationMs: number, owner?: string, failed = false): void => {
      observe(
        Promise.resolve().then(() =>
          onStep(phase, Math.round(durationMs), owner, {
            revision,
            cause_kind: batch === undefined ? 'selection' : 'contributions',
            merged_mutation_count: batch?.count ?? 0,
            ...(batch && { repeat_count: batch.repeat }),
            dirty_categories_kind: dirty || 'none',
            outcome: failed ? 'failure' : 'success',
          }),
        ),
      );
    });
  const timed = <T>(phase: string, run: () => T | Promise<T>, packageName?: string): T | Promise<T> => {
    if (!report) return run();
    const started = performance.now();
    const done = (failed: boolean): void => report(phase, performance.now() - started, packageName, failed);
    try {
      const result = Promise.resolve(run());
      // Observe the same promise the caller awaits, without another pause before its readiness check.
      void result.then(
        () => done(false),
        () => done(true),
      );
      return result;
    } catch (error) {
      done(true);
      throw toError(error);
    }
  };
  return { report, timed };
}
