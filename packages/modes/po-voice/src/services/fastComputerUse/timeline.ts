import type { ComputerStep } from '@agimon-ai/po-core/liveDesktop';

import type { PlanState } from './plan';

const MAX_ENTRIES = 400;
/** Steps the model sees in full, each with the picture of its state. */
const FULL = 40;
/** Newest steps retain longer descriptions even on a busy timeline. */
const KEEP = 5;
/** Steps that stay in the context of an Actor, across tasks and directions, when nothing sums them up. */
export const ACTOR_STEPS = 120;
/** After this many steps since the last checkpoint, a small model sums them up. */
export const COMPACT_STEPS = 60;
/** After a failure, the next try waits for this many steps. */
const RETRY_STEPS = 10;
const CHECKPOINT_TEXT = 6_000;
/** Lines in full, with what was said between the steps. */
const MAX_LINES = 100;
const ROOM = 16_000;
const LATEST_TEXT = 900;
const MAX_TEXT = 300;
const SHORT_TEXT = 110;

export interface StepPicture {
  readonly data: string;
  readonly mimeType: string;
}
/** What there was just before an action, never after it. */
export interface StepState {
  readonly capturedAt?: number;
  readonly attemptedAt?: number;
  readonly window?: string;
  /** What the agent wrote about this state. */
  readonly note?: string;
  /** A small picture of the screen. It arrives a moment later. */
  readonly picture?: Promise<StepPicture | undefined>;
}

/** The steps to sum up. The work goes on meanwhile. */
export interface Compaction {
  /** The last checkpoint and everything after it. */
  readonly input: string;
  /** Puts the summary in the place of those steps. What came later stays. Without a summary, everything stays. */
  finish(summary?: string): boolean;
}

interface Line {
  readonly at: number;
  readonly name: string;
  readonly text: string;
}
/** One finished line of the call, or what the Mac played. */
export interface Said {
  readonly at: number;
  readonly said: 'person' | 'live' | 'mac';
  readonly text: string;
  readonly time: number;
}
/** What the person or an agent asked for. */
export interface Directed extends Line {
  readonly from: string;
  text: string;
  readonly time: number;
  /** The last step the giver knew about. */
  readonly step?: number;
  /** The last step when it was given. It leaves the context together with the steps of that time. */
  readonly after: number;
  /** A decision has read it. */
  seen: boolean;
}
/** A plan, a move to its next step, or its end. The newest one counts. */
interface Planned {
  readonly at: number;
  readonly plan: PlanState | undefined;
}
interface Step {
  /** Its place among all entries. */
  readonly at: number;
  readonly capturedAt?: number;
  readonly attemptedAt?: number;
  readonly id: number;
  readonly did: string;
  readonly window: string;
  readonly note: string;
  picture?: StepPicture;
  /** What the Mac answered, when no later state can show it. */
  answer?: string;
  /** What it brought to the screen. */
  showed?: string;
}
/** What the Actors read in order. Speech and the plan reach them in parts of their own. */
type Shown = Line | Directed | Step;
type Entry = Shown | Said | Planned;

const isStep = (entry: Entry): entry is Step => 'did' in entry;
const isSaid = (entry: Entry): entry is Said => 'said' in entry;
const isPlanned = (entry: Entry): entry is Planned => 'plan' in entry;
const isDirected = (entry: Entry): entry is Directed => 'seen' in entry;
const isShown = (entry: Entry): entry is Shown => isStep(entry) || 'name' in entry;
const cut = (text: string, length: number): string => {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > length ? line.slice(0, length - 1) + '…' : line;
};
const action = ({ did, answer, showed }: Step, length: number): string =>
  cut(did, length) +
  (answer ? ' (' + cut(answer, length) + ')' : '') +
  (showed ? ', then showed: ' + cut(showed, length) : '');

/** The one history of the conversation: what was said and asked for, the plans, and every step on the screen. The main
 * agent, the Actors, the planner and Live all read this, each with a query of its own.
 *
 * A step is { action, note, state }, in order, across requests, with what was said in between. The
 * state is from before the action. What an action led to is the state of the step after it. */
export class Timeline {
  #entries: Entry[] = [];
  #last = 0;
  #count = 0;
  #checkpoint = { at: 0, step: 0, text: '' };
  #compacting?: object;
  #due = COMPACT_STEPS;

  clear(): void {
    this.#entries = [];
    this.#last = 0;
    this.#count = 0;
    this.#checkpoint = { at: 0, step: 0, text: '' };
    this.#compacting = undefined;
    this.#due = COMPACT_STEPS;
  }

  /** The number of the newest step. */
  get last(): number {
    return this.#last;
  }

  #add(entry: Entry): void {
    this.#entries.push(entry);
    if (this.#entries.length <= MAX_ENTRIES) return;
    // What a query can still ask for stays. Everything else leaves, oldest first.
    const plan = this.#entries.findLast(isPlanned);
    const over = this.#last - ACTOR_STEPS;
    const oldest = this.#entries.findIndex((item) => {
      if (isStep(item)) return item.id <= over;
      return isDirected(item) ? item.after <= over : item !== plan;
    });
    this.#entries.splice(Math.max(oldest, 0), 1);
  }

  #steps(): Step[] {
    return this.#entries.filter(isStep);
  }

  /** What the Actors still see one by one. Everything before it is in the checkpoint. */
  #since(): Shown[] {
    return this.#entries.filter(isShown).filter((entry) => entry.at > this.#checkpoint.at);
  }

  /** The first step that is shown in full. */
  #from(): number {
    return Math.max(this.#checkpoint.step + 1, this.#last - FULL + 1);
  }

  #summary(): string[] {
    const { step, text } = this.#checkpoint;
    return text ? ['{ checkpoint of steps 1 to ' + step + ': ' + text + ' }'] : [];
  }

  /** The steps to sum up now. Nothing when it is too early, or while a summary is being written. */
  compaction(): Compaction | undefined {
    if (this.#compacting || this.#last < this.#due) return undefined;
    const work = (this.#compacting = {});
    const [at, step] = [this.#count, this.#last];
    return {
      input: [...this.#summary(), ...this.#since().map((entry) => this.#line(entry, MAX_TEXT))].join('\n'),
      finish: (summary) => {
        if (this.#compacting !== work) return false;
        this.#compacting = undefined;
        const text = summary?.trim().slice(0, CHECKPOINT_TEXT);
        this.#due = text ? step + COMPACT_STEPS : this.#last + RETRY_STEPS;
        if (!text) return false;
        this.#checkpoint = { at, step, text };
        this.#drop();
        return true;
      },
    };
  }

  /** Something that is not a step: what somebody said, a fact, a marker. */
  add(name: string, text: string): void {
    this.#add({ at: ++this.#count, name, text });
  }

  say(said: Said['said'], text: string): void {
    this.#add({ at: ++this.#count, said, text, time: Date.now() });
  }

  /** The newest lines of the call that fit, oldest first. */
  heard(room: number, since = 0): readonly Said[] {
    const lines: Said[] = [];
    let size = 0;
    for (const entry of this.#entries.toReversed()) {
      if (!isSaid(entry)) continue;
      size += entry.text.length;
      if (size > room || entry.time <= since) break;
      lines.unshift(entry);
    }
    return lines;
  }

  direct(from: string, text: string, step?: number): void {
    this.#add({
      at: ++this.#count,
      name: from + ' said',
      from,
      text,
      time: Date.now(),
      after: this.#last,
      seen: false,
      ...(step === undefined ? {} : { step }),
    });
  }

  /** What was asked for since the steps that are still in the context. */
  directions(): readonly Directed[] {
    return this.#entries
      .filter(isDirected)
      .filter(({ after }) => this.#last - after < ACTOR_STEPS)
      .slice(-ACTOR_STEPS);
  }

  /** The sentence goes on, so the newest request of this speaker has more words. */
  amend(from: string, text: string): void {
    const line = this.#entries.filter(isDirected).findLast((entry) => entry.from === from);
    if (line) line.text = text;
  }

  /** A decision has read all of them. */
  readDirections(): void {
    for (const line of this.#entries.filter(isDirected)) line.seen = true;
  }

  planned(plan: PlanState | undefined): void {
    this.#add({ at: ++this.#count, plan });
  }

  get plan(): PlanState | undefined {
    return this.#entries.findLast(isPlanned)?.plan;
  }

  /** The saved part of the same conversation, after a reconnect. It goes before everything that is new. */
  recall(said: readonly { from: 'person' | 'live'; text: string; at: number }[], plan?: PlanState): void {
    this.#entries.unshift(
      ...said.map(({ from, text, at }) => ({ at: 0, said: from, text, time: at })),
      ...(plan ? [{ at: 0, plan }] : []),
    );
  }

  act(did: string, { window = '', note = '', picture, capturedAt, attemptedAt }: StepState = {}): number {
    const step: Step = { at: ++this.#count, id: ++this.#last, did, window, note, capturedAt, attemptedAt };
    this.#add(step);
    void picture?.then(
      (small) => {
        if (small && step.id >= this.#from()) step.picture = small;
      },
      () => undefined,
    );
    this.#drop();
    return step.id;
  }

  answer(id: number, text: string): void {
    const step = this.#steps().find((entry) => entry.id === id);
    if (step) step.answer = text;
  }

  show(id: number, text: string): void {
    const step = this.#steps().find((entry) => entry.id === id);
    if (step) step.showed = text;
  }

  /** Pictures that are no longer shown are not kept. */
  #drop(): void {
    const from = this.#from();
    for (const step of this.#steps()) if (step.id < from) step.picture = undefined;
  }

  /** The newest steps as data, for the agent that steers. */
  steps(count: number): ComputerStep[] {
    return this.#steps()
      .slice(-count)
      .map((step) => ({
        step: step.id,
        ...(step.window ? { window: cut(step.window, SHORT_TEXT) } : {}),
        action: action(step, MAX_TEXT),
        ...(step.note ? { note: cut(step.note, MAX_TEXT) } : {}),
      }));
  }

  /** The states of the steps shown in full, oldest first. */
  pictures(): (StepPicture & { readonly caption: string })[] {
    return this.#steps().flatMap(({ id, picture }) =>
      picture ? [{ ...picture, caption: 'state of step ' + id + ', before its action:' }] : [],
    );
  }

  #full(step: Step, length: number): string {
    const window = step.window ? JSON.stringify(cut(step.window, SHORT_TEXT)) : '';
    const state = [step.picture ? 'picture ' + step.id : '', window].filter(Boolean).join(' of ');
    return (
      '{ step: ' +
      step.id +
      ', action: ' +
      action(step, length) +
      (step.note ? ', note: ' + cut(step.note, length) : '') +
      (state ? ', state: ' + state : '') +
      (step.capturedAt ? ' capturedAt=' + step.capturedAt + ' attemptedAt=' + step.attemptedAt : '') +
      ' }'
    );
  }

  #line(entry: Shown, length: number): string {
    return isStep(entry) ? this.#full(entry, length) : '{ ' + entry.name + ': ' + cut(entry.text, length) + ' }';
  }

  /** Compact consecutive repeats without reordering actions or merging distinct results. */
  #short(steps: readonly Step[]): string[] {
    const groups: Step[][] = [];
    for (const step of steps) {
      const group = groups.at(-1);
      const last = group?.at(-1);
      if (
        group &&
        last &&
        last.did === step.did &&
        last.window === step.window &&
        last.answer === step.answer &&
        last.showed === step.showed
      )
        group.push(step);
      else groups.push([step]);
    }
    return groups.map((group) => {
      const [first, last] = [group[0]!, group.at(-1)!];
      return (
        '{ ' +
        (group.length > 1
          ? 'steps: ' + first.id + ' to ' + last.id + ', times: ' + group.length
          : 'step: ' + first.id) +
        ', action: ' +
        action(first, SHORT_TEXT) +
        (last.note ? ', note: ' + cut(last.note, SHORT_TEXT) : '') +
        ' }'
      );
    });
  }

  text(): string {
    const from = this.#from();
    const entries = this.#since();
    const older = [
      ...this.#summary(),
      ...this.#short(
        entries
          .filter(isStep)
          .slice(-ACTOR_STEPS)
          .filter((step) => step.id < from),
      ),
    ];
    // What was said or found since the last short step stays too, also before anything was done.
    const start = entries.findLastIndex((entry) => isStep(entry) && entry.id < from) + 1;
    const recent = entries
      .slice(start)
      .filter((entry, index) => isStep(entry) || start + index >= entries.length - MAX_LINES);
    const lengthOf = (entry: Entry, length: number) => {
      if (!isStep(entry) || entry.id <= this.#last - KEEP) return length;
      return entry.id === this.#last ? LATEST_TEXT : MAX_TEXT;
    };
    const render = (length: number) => recent.map((entry) => this.#line(entry, lengthOf(entry, length)));
    const size = (lines: readonly string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0);
    const full = render(MAX_TEXT);
    const shown = size(older) + size(full) > ROOM ? render(SHORT_TEXT) : full;
    return [...older, ...shown].join('\n') || 'none';
  }
}
