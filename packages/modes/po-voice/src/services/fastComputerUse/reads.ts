import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';
import { Check } from 'typebox/value';

import { ActorIn, ActorOut } from '../../schemas/fastComputerUse';
import { bindAction, type BoundOperation, type CatalogEntry } from './catalog';
import type { ContextTimeline } from './contextTimeline';
import { plain, type Goal, type Turn } from './intent';
import type { StepPicture } from './timeline';

export type Projection = ReturnType<ContextTimeline['project']>;

/** All fields are data. Mutable review handles, leases and effects stay with the caller. */
export interface ReadFrame {
  readonly decisionRevision: number;
  readonly decisionId: number;
  readonly authorityEpoch: number;
  readonly stopEpoch: number;
  readonly parent: number;
  readonly revision: number;
  readonly goal: Goal;
  /** The current step of the plan. It is what the Actors work towards, inside the goal. */
  readonly step?: string;
  readonly turn?: Turn;
  readonly sampleId: number;
  readonly capturedAt: number;
  readonly screen: ComputerControlScreen;
  readonly aliases: Readonly<Record<string, string>>;
  readonly catalog: readonly CatalogEntry[];
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly versions: Readonly<Record<string, number>>;
  /** False once waiting has brought nothing new. */
  readonly waitable?: boolean;
  readonly images: readonly (StepPicture & { readonly caption: string })[];
}
export interface ReadSnapshot extends ReadFrame {
  readonly role: 'actor';
  readonly readId: number;
  readonly goalRevision: number;
  readonly turnRevision: number;
  readonly projection: Projection;
  readonly serializedInput: string;
  readonly operation?: BoundOperation;
}
export interface Answer {
  readonly read: ReadSnapshot;
  readonly output: ActorOut;
  /** 0 to 100, as the Actor judges itself. It only ranks answers and never allows anything. */
  readonly sure?: number;
  /** The number of the plan step it works on, as the Actor sees it. */
  readonly at?: number;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
export const copyData = <T>(value: T): T => freeze(structuredClone(value));

/** Service-issued recording handles are opaque identities, not clonable capabilities. */
export function sealFrame(frame: ReadFrame): ReadFrame {
  const { catalog, ...data } = frame;
  return Object.freeze({ ...copyData(data), catalog: Object.freeze([...catalog]) });
}

// Only close containers. Never complete a truncated string, key or action value.
function actorArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  for (const suffix of ['', '}', '}}', ']}}']) {
    try {
      return JSON.parse(raw + suffix);
    } catch {
      // Try the next possible closing sequence for this schema.
    }
  }
  return undefined;
}

// Discard only inert annotations. Unknown controls, targets and permissions remain errors.
function withoutCommentary(input: object) {
  const fields: Record<string, unknown> = { ...input };
  for (const key of ['reason', 'explanation', 'rationale']) {
    if (typeof fields[key] === 'string') delete fields[key];
  }
  if (typeof fields.confidence === 'number' && Number.isFinite(fields.confidence)) delete fields.confidence;
  return fields;
}

/** The turn that set the goal cannot also revise it. */
export const revisable = ({ turn, goal }: Pick<ReadFrame, 'turn' | 'goal'>) =>
  !turn || !goal.objective.trim().endsWith(turn.words.trim());

/** These change a setting, and nothing on the screen says whether anybody wants that. */
const SWITCHES: ReadonlySet<string> = new Set(['check', 'uncheck', 'toggle']);

/** The quoted words were really said by the person or the main agent. A plan is a route and allows nothing. */
function wasAsked({ goal, turn, evidence }: ReadSnapshot, asked: string | undefined): boolean {
  const words = plain(asked ?? '');
  return (
    !!words &&
    [goal.objective, turn?.words, evidence.directions].some(
      (text) => typeof text === 'string' && plain(text).includes(words),
    )
  );
}

export function answerFor(read: ReadSnapshot, calls: readonly { name: string; arguments: unknown }[]): Answer | string {
  if (calls.length !== 1 || calls[0]?.name !== 'decide') return 'call';
  const raw = actorArguments(calls[0].arguments);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'schema';
  const output = withoutCommentary(raw);
  if (output.action && typeof output.action === 'object' && !Array.isArray(output.action)) {
    const normalized = withoutCommentary(output.action);
    // Models often put the region beside the action. It only narrows the evidence fence, so its place is not a choice.
    if (Object.hasOwn(output, 'region')) {
      normalized.region ??= output.region;
      delete output.region;
    }
    for (const key of [
      'elementRef',
      'app',
      'text',
      'key',
      'direction',
      'amount',
      'action',
      'value',
      'asked',
      'region',
    ]) {
      if (normalized[key] === null || normalized[key] === '') delete normalized[key];
    }
    if (Number.isSafeInteger(normalized.value)) normalized.value = String(normalized.value);
    output.action = normalized;
  }
  const sure =
    typeof output.sure === 'number' && output.sure >= 0 && output.sure <= 100 ? { sure: output.sure } : undefined;
  const at = Number.isSafeInteger(output.at) && Number(output.at) > 0 ? { at: Number(output.at) } : undefined;
  // One extra or missing note must not cost a click. The catalog still decides what an action may do.
  const decision = ['action', 'reply', 'ask', 'check', 'critic', 'plan', 'look', 'wait', 'goal'].find(
    (key) => output[key],
  );
  if (!decision || (decision === 'action' && (output.ask || output.reply))) return 'schema';
  for (const key of Object.keys(output)) if (key !== decision && key !== 'fact') delete output[key];
  if (typeof output.fact !== 'string' || !output.fact.trim()) delete output.fact;
  if (decision === 'action') output.fact ??= (output.action as { expect?: unknown }).expect;
  if (!Check(ActorOut, output)) return 'schema';
  if ('goal' in output && !revisable(read)) return 'goal_unchanged';
  if ('wait' in output && read.waitable === false) return 'wait_exhausted';
  if (!('action' in output)) return { read, output, ...sure, ...at };
  const { asked, ...action } = output.action;
  const operation = bindAction(read.catalog, action);
  if (typeof operation === 'string') return operation;
  if (operation.kind === 'desktop' && SWITCHES.has(operation.input.kind) && !wasAsked(read, asked))
    return 'setting_not_asked';
  const aliases = output.action.region;
  let bound = operation;
  if (aliases?.length) {
    const target = operation.kind === 'desktop' ? operation.input.ref : undefined;
    const region = new Set<string>(target ? [target] : []);
    for (const alias of aliases) {
      if (!target || !Object.hasOwn(read.aliases, alias)) return 'region_alias';
      const ref = read.aliases[alias];
      if (!ref || read.screen.elements.filter((node) => node.ref === ref && !node.secure).length !== 1)
        return 'region_ref';
      region.add(ref);
    }
    bound = Object.freeze({ ...operation, region: Object.freeze([...region]) });
  }
  return { read: Object.freeze({ ...read, operation: bound }), output, ...sure, ...at };
}

export function sealRead(frame: ReadFrame, view: Projection): ReadSnapshot {
  const projection = copyData(view);
  const turn = frame.turn?.disposition === 'open' ? frame.turn.words : undefined;
  const input = {
    goal: frame.step ?? frame.goal.objective,
    state: JSON.stringify({ ...frame.evidence, roleContext: projection }),
    actions: frame.catalog.map((entry) => entry.key),
    ...(turn && { turn }),
  };
  if (!Check(ActorIn, input)) throw new Error('Invalid Fast read.');
  return Object.freeze({
    ...frame,
    role: 'actor',
    projection,
    readId: projection.call,
    goalRevision: frame.goal.revision,
    turnRevision: frame.turn?.sequence ?? 0,
    serializedInput: JSON.stringify(input),
  });
}
