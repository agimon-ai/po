import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';
import { fingerprint } from '@agimon-ai/po-reconcile';
import { initialTransition, setup, transition } from 'xstate';

import { controlTarget, NextActions } from './nextActions';
import { screenHash } from './screenWatch';

const machine = setup({
  types: { events: {} as { type: 'assessed' | 'proposed' | 'send' | 'received' | 'finish' | 'cancel' } },
}).createMachine({
  initial: 'assessing',
  on: { cancel: '.retired' },
  states: {
    assessing: { on: { assessed: 'choosing' } },
    choosing: { on: { proposed: 'checking' } },
    checking: { on: { send: 'sending', finish: 'finished' } },
    sending: { on: { received: 'verifying' } },
    verifying: {},
    finished: {},
    retired: {},
  },
});

/** A new capture gets a new decision even if it returns to the same hash. Never use wall time for ordering. */
export class ScreenDecision {
  #phase = initialTransition(machine)[0];
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  constructor(
    readonly sequence: number,
    readonly revision: number,
    readonly capturedAt: number,
    readonly hash: string,
    lifetime: AbortSignal,
  ) {
    this.signal = AbortSignal.any([lifetime, this.controller.signal]);
  }
  advance(type: 'assessed' | 'proposed' | 'send' | 'received' | 'finish') {
    if (this.signal.aborted) return false;
    const [next] = transition(machine, this.#phase, { type });
    if (next.value === this.#phase.value) return false;
    this.#phase = next;
    return true;
  }
  cancel() {
    [this.#phase] = transition(machine, this.#phase, { type: 'cancel' });
    this.controller.abort();
  }
}

type Action = Readonly<Record<string, unknown>>;
const writing = (action: Action) => action.kind === 'type' || action.kind === 'set_value';
function target(screen: ComputerControlScreen, action: Action) {
  const node = screen.elements.find((n) => n.ref === action.elementRef);
  return controlTarget(screen, node, action.app);
}
/** Report the previous action as evidence for the next decision. */
export class ScreenDecisions {
  #sequence = 0;
  #revision = 1;
  active?: ScreenDecision;
  #last?: { target: string; hash: string; writing: boolean; uncertain: boolean; expected?: string };
  readonly next = new NextActions();
  feedback(screen: ComputerControlScreen, aliases: ReadonlyMap<string, string>) {
    return { previousEffect: this.effect(screen), toolResult: this.next.result(screen, aliases) };
  }
  redirect(person: boolean) {
    this.active?.cancel();
    this.#revision++;
    this.next.reset();
    if (person && !this.#last?.uncertain) this.#last = undefined;
  }
  begin(screen: ComputerControlScreen, at: number, lifetime: AbortSignal) {
    this.active?.cancel();
    this.active = new ScreenDecision(++this.#sequence, this.#revision, at, screenHash(screen), lifetime);
    return this.active;
  }
  sent(screen: ComputerControlScreen, action: Action, uncertain: boolean, satisfied = false) {
    const expected = writing(action) ? fingerprint([action.value ?? action.text]) : undefined;
    this.#last = {
      target: target(screen, action),
      hash: screenHash(screen),
      writing: writing(action),
      uncertain,
      expected,
    };
    this.next.sent(
      screen,
      action,
      this.#last.target,
      expected,
      uncertain ? 'unknown' : satisfied ? 'already satisfied' : 'sent',
    );
  }
  effect(screen: ComputerControlScreen) {
    if (!this.#last) return 'none';
    const last = this.#last;
    if (last.writing) {
      const matches = screen.elements.filter(
        (n) => !n.secure && n.value !== undefined && n.value.length < 2048 && controlTarget(screen, n) === last.target,
      );
      if (matches.length === 1 && fingerprint([matches[0]!.value]) === last.expected) {
        last.uncertain = false;
        return 'field value confirmed, downstream effect not verified';
      }
    }
    if (this.#last.uncertain) return 'receipt unknown; do not repeat';
    return this.#last.hash === screenHash(screen) ? 'no visible change' : 'screen changed; verify the intended result';
  }
}
