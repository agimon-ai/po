import type {
  LiveComputerUseService,
  LiveDesktopEpoch,
  LiveDesktopGrantContext,
  LiveScreen,
} from '@agimon-ai/po-core/liveDesktop';

import type { ScreenAction } from '../../types/realtime';
import type { LiveScreenRequest } from '../globalLiveCompanion/type';

const unknownResult = 'I could not confirm that.';
type BrokerResult = Awaited<ReturnType<LiveComputerUseService['proposeAct']>>;
/** `before` is what the broker read just before acting. */
export type Proposed = { settlement: Settlement; before?: LiveScreen | undefined };
type Settlement = 'executed' | Extract<BrokerResult, { outcome: 'blocked' }>['settlement'];
const spoken = {
  refused: 'The app refused the action.',
  timeout: 'The app did not reply in time. I could not confirm the action.',
  uncertain: unknownResult,
  cancelled: 'The action was cancelled.',
} satisfies Record<Exclude<Settlement, 'executed'>, string>;
const unchanged = 'I saw no visible change.';
const stuck = 'I tried that twice and saw no visible change, so I stopped.';

export type LiveStage = 'early_read' | 'read' | 'plan' | 'highlight' | 'approval' | 'act' | 'check';
/** Receives a stage name and a duration only, so it is safe while screen content is present. */
export type LiveStageSink = (stage: LiveStage, durationMs: number) => void;

/** Refuses a step that was already tried twice in this grant without a visible change. */
export interface StepLimit {
  key(fingerprint: string, action: unknown): Promise<string>;
  reached(key: string): boolean;
  record(key: string, result: string): void;
}

export function createStepLimit(digest: (value: unknown) => Promise<string>, max = 2) {
  const tries = new Map<string, number>();
  return {
    for: (lease: LiveDesktopEpoch): StepLimit => ({
      // Only a digest is kept: the action can hold text the person dictated.
      key: (fingerprint, action) => digest([lease.grantId, lease.epoch, fingerprint, action]),
      reached: (key) => (tries.get(key) ?? 0) >= max,
      record(key, result) {
        if (result === unchanged) tries.set(key, (tries.get(key) ?? 0) + 1);
        else if (result === 'Done.') tries.clear();
      },
    }),
    clear: () => tries.clear(),
  };
}

function target(screen: LiveScreen, ref: string) {
  const matches = screen.controls.filter((node) => node.ref === ref);
  return matches.length === 1 ? matches[0] : undefined;
}

function inside(area: NonNullable<LiveScreen['controls'][number]['bounds']>, node: LiveScreen['controls'][number]) {
  const b = node.bounds;
  if (!b) return false;
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  return x >= area.x && x <= area.x + area.width && y >= area.y && y <= area.y + area.height;
}

/** Moving the contents by hand makes the same scroll a new step. */
function stepKey(limit: StepLimit, screen: LiveScreen, node: LiveScreen['controls'][number], action: ScreenAction) {
  const { bounds } = node;
  const contents =
    action.kind === 'scroll' && bounds
      ? screen.controls.filter((item) => inside(bounds, item)).map((item) => [item.ref, item.bounds])
      : [];
  return limit.key(node.fingerprint, [action, contents]);
}

// A scroll area stays where it is. Its contents, or its scroll bar, must be seen to move.
function scrolled(area: LiveScreen['controls'][number], before: LiveScreen, after: LiveScreen) {
  let replaced = false;
  for (const node of before.controls) {
    if (node.ref === area.ref || !area.bounds || !inside(area.bounds, node)) continue;
    const next = target(after, node.ref);
    if (!next || next.role !== node.role || next.label !== node.label) {
      replaced = true;
      continue;
    }
    if (node.role === 'AXScrollBar' && next.value !== node.value) return 'Done.';
    if (next.bounds && node.bounds && (next.bounds.x !== node.bounds.x || next.bounds.y !== node.bounds.y))
      return 'Done.';
  }
  return replaced ? unknownResult : unchanged;
}

// Snapshot IDs and unrelated changes (including a clock ticking) are not proof of success.
function check(action: ScreenAction, ref: string, before: LiveScreen, after: LiveScreen) {
  const a = target(before, ref);
  const b = target(after, ref);
  if (!a || !b || a.role !== b.role || a.label !== b.label) return unknownResult;
  switch (action.kind) {
    case 'focus':
      return !a.focused && b.focused ? 'Done.' : unchanged;
    case 'type':
      return b.value !== a.value && b.value?.includes(action.text) ? 'Done.' : unchanged;
    case 'expand':
    case 'collapse':
      return b.expanded !== a.expanded && b.expanded === (action.kind === 'expand' ? 1 : 0) ? 'Done.' : unchanged;
    case 'scroll':
    case 'scroll_to':
      if (b.bounds && a.bounds && (a.bounds.x !== b.bounds.x || a.bounds.y !== b.bounds.y)) return 'Done.';
      return action.kind === 'scroll' ? scrolled(a, before, after) : unchanged;
    case 'press':
      return (['state', 'selected', 'expanded', 'value'] as const).some(
        (key) => b[key] !== undefined && b[key] !== a[key],
      )
        ? 'Done.'
        : unchanged;
  }
}

async function timed<T>(stage: LiveStageSink, name: LiveStage, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    stage(name, performance.now() - started);
  }
}

/** The largest area that scrolls. No model, no screenshot and no approval are involved. */
export async function executeScroll(
  direction: 'up' | 'down',
  admitted: {
    broker: LiveComputerUseService;
    grant: LiveDesktopGrantContext;
    lease: LiveDesktopEpoch;
    signal: AbortSignal;
  },
  current: () => boolean,
  propose: (action: unknown, signal: AbortSignal) => Promise<Proposed>,
  limit: StepLimit,
  stage: LiveStageSink,
  early?: LiveScreen,
): Promise<string> {
  const { broker, grant, lease, signal } = admitted;
  if (!grant.capabilities.control) return 'I can only look and point in this session.';
  const read = async () => {
    if (!current()) return;
    const screen = await broker.readScreen(lease, { includeScreenshot: false }, signal);
    return current() && screen.revision ? screen : undefined;
  };
  try {
    const seen = early?.revision ? early : await timed(stage, 'read', read);
    if (!seen || !current()) return unknownResult;
    const size = (node: LiveScreen['controls'][number]) => node.bounds!.width * node.bounds!.height;
    const area = seen.controls
      .filter((node) => node.enabled && node.fingerprint && node.bounds && node.actions.includes('scroll'))
      .reduce<LiveScreen['controls'][number] | undefined>(
        (best, node) => (!best || size(node) > size(best) ? node : best),
        undefined,
      );
    if (!area) return 'I found nothing to scroll in that window.';
    const action = { kind: 'scroll', direction, amount: 'page' } as const;
    if (limit.reached(await stepKey(limit, seen, area, action))) return stuck;
    if (!current()) return unknownResult;
    const { settlement, before } = await propose(
      { kind: 'computer', action: { ...action, elementRef: area.ref, fingerprint: area.fingerprint } },
      signal,
    );
    if (settlement !== 'executed') return spoken[settlement];
    // The person may have scrolled since the first read. Only the broker's own read can prove this step moved anything.
    const start = before && target(before, area.ref);
    if (!before || !start) return unknownResult;
    const key = await stepKey(limit, before, start, action);
    const after = await timed(stage, 'check', read);
    if (!after || !current()) return unknownResult;
    const result = check(action, area.ref, before, after);
    limit.record(key, result);
    return result;
  } catch {
    return unknownResult;
  }
}

/** Undefined hands only the original words back. Never hand back after starting a step. */
export async function executeScreenPlan(
  input: LiveScreenRequest,
  admitted: {
    broker: LiveComputerUseService;
    grant: LiveDesktopGrantContext;
    lease: LiveDesktopEpoch;
    signal: AbortSignal;
  },
  current: () => boolean,
  propose: (action: unknown, signal: AbortSignal) => Promise<Proposed>,
  limit: StepLimit,
  stage: LiveStageSink,
): Promise<string | undefined> {
  const { broker, grant, lease } = admitted;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([admitted.signal, lifetime.signal]);
  let started = false;
  const active = async () => {
    if (!current()) return false;
    const status = await broker.status();
    return current() && status.phase === 'active' && status.grantId === lease.grantId && status.epoch === lease.epoch;
  };
  const read = async (includeScreenshot = false) => {
    if (!(await active())) return;
    const screen = await broker.readScreen(lease, { includeScreenshot }, signal);
    return current() && screen.revision ? screen : undefined;
  };
  try {
    const screen = await timed(stage, 'read', () => read(true));
    if (!screen || !current()) return unknownResult;
    // The host planner parses the entire provider response against this observation.
    const steps = await timed(stage, 'plan', () =>
      input.planScreen({ words: input.transcript, screen, signal, grant }),
    );
    if (!(await active())) return unknownResult;
    if (!steps.length || steps.length > 3) return;
    if (steps.length === 1 && steps[0]?.kind === 'ask') return steps[0].question;
    for (const step of steps) {
      if (step.kind !== 'highlight' && step.kind !== 'act') return;
      const node = target(screen, step.ref);
      if (!node?.bounds || !node.fingerprint || (step.kind === 'act' && (!grant.capabilities.control || !node.enabled)))
        return;
    }
    let result = 'Highlighted.';
    for (const step of steps) {
      if (step.kind !== 'highlight' && step.kind !== 'act') return unknownResult;
      const original = target(screen, step.ref);
      const before = await read();
      const node = before && target(before, step.ref);
      if (!before || !node?.bounds || !original || original.fingerprint !== node.fingerprint || !current())
        return unknownResult;
      const key = step.kind === 'act' ? await stepKey(limit, before, node, step.action) : undefined;
      if (key && limit.reached(key)) return stuck;
      if (!current()) return unknownResult;
      started = true;
      const { bounds } = node;
      const { settlement: highlight } = await timed(stage, 'highlight', () =>
        propose({ kind: 'annotate', annotation: { rect: bounds } }, signal),
      );
      if (highlight !== 'executed') return spoken[highlight];
      if (step.kind === 'highlight') continue;
      if (!node.enabled || !current()) return unknownResult;
      const action = { ...step.action, elementRef: node.ref, fingerprint: node.fingerprint };
      const { settlement } = await propose({ kind: 'computer', action }, signal);
      if (settlement !== 'executed') return spoken[settlement];
      const after = await timed(stage, 'check', () => read());
      if (!after || !current()) return unknownResult;
      result = check(step.action, step.ref, before, after);
      if (key) limit.record(key, result);
      if (result !== 'Done.') return result;
    }
    return (await active()) ? result : unknownResult;
  } catch {
    return started || !current() ? unknownResult : undefined;
  } finally {
    lifetime.abort();
  }
}
