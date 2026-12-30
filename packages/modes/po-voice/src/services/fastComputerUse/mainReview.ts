import type { ComputerMarker, ComputerProgress } from '@agimon-ai/po-core/liveDesktop';
import { assign, initialTransition, setup, transition } from 'xstate';

/** Delivery, a progress read and an advisory answer are not review decisions. Only
 * the current parked marker can settle, and only once. A stop retires timers too. */
const review = setup({
  types: {
    context: {} as { marker: number },
    events: {} as
      | { type: 'park'; marker: number }
      | { type: 'timeout'; marker: number }
      | { type: 'decide'; marker: number; issue?: number; outcome: 'complete' | 'blocked' | 'ask' }
      | { type: 'resume' | 'stop' },
  },
  guards: { current: ({ context, event }) => 'marker' in event && event.marker === context.marker },
}).createMachine({
  initial: 'ready',
  context: { marker: 0 },
  on: {
    park: { target: '.waiting', actions: assign({ marker: ({ event }) => event.marker }) },
    resume: '.ready',
    stop: '.stopped',
  },
  states: {
    ready: {},
    stopped: {},
    settled: {},
    waiting: {
      on: { decide: { guard: 'current', target: 'settled' }, timeout: { guard: 'current', target: 'reminder' } },
    },
    reminder: {
      on: { decide: { guard: 'current', target: 'settled' }, timeout: { guard: 'current', target: 'unresolved' } },
    },
    unresolved: { on: { decide: { guard: 'current', target: 'settled' } } },
  },
});

export class MainReview {
  #state = initialTransition(review)[0];
  #issue?: ComputerMarker;

  /** In marker creation order. A running issue need not have a parked review. */
  observe({ id, step, reason, note }: ComputerMarker): void {
    if (reason === 'blocked' || reason === 'stuck') this.#issue = { id, step, reason, note };
  }

  resolve(marker: number): void {
    if (this.#issue?.id === marker) this.#issue = undefined;
  }

  progress(): Pick<ComputerProgress, 'issue'> {
    return this.#issue ? { issue: { ...this.#issue } } : {};
  }
  get pending() {
    return this.#state.matches('waiting') || this.#state.matches('reminder') || this.#state.matches('unresolved')
      ? this.#state.context.marker
      : undefined;
  }
  apply(event: Parameters<typeof review.transition>[1]) {
    if (event.type === 'decide') {
      // Validate both identities before consuming the one-shot parked review.
      if (event.issue !== undefined && event.issue !== this.#issue?.id) return;
      if (event.outcome === 'complete' && this.#issue && (event.issue ?? event.marker) !== this.#issue.id) return;
    }
    const previous = this.#state;
    [this.#state] = transition(review, previous, event);
    if (event.type === 'stop') this.#issue = undefined;
    if (
      event.type === 'decide' &&
      event.outcome === 'complete' &&
      previous !== this.#state &&
      this.#state.matches('settled')
    )
      this.resolve(event.issue ?? event.marker);
    return previous !== this.#state ? this.#state.value : undefined;
  }
}
