import { assign, initialTransition, setup, transition } from 'xstate';

export type Ticket = { readonly revision: number; readonly owner: number; readonly parent: number };
type Step = Ticket & { readonly step: string; readonly expected: string };
type Delivery = 'sent' | 'unknown';
type Observation = Step & { readonly actionId: number; readonly outcome: Delivery; readonly result: string };
interface Chain {
  readonly revision: number;
  readonly base: number;
  readonly lastOwner: number;
  readonly head?: Step;
  readonly outcome?: Delivery;
  readonly observed: readonly Observation[];
}
type Event =
  | { type: 'claim'; ticket: Ticket; step: string; expected: string }
  | { type: 'send'; ticket: Ticket }
  | { type: 'redirect' }
  | { type: 'receipt'; owner: number; outcome: Delivery | 'unsent' }
  | { type: 'observe'; owner: number; result: string };

const machine = setup({
  types: { context: {} as Chain, events: {} as Event },
  actions: { invalidate: assign(({ context }) => ({ revision: context.revision + 1 })) },
}).createMachine({
  context: { revision: 1, base: 0, lastOwner: 0, observed: Object.freeze([]) },
  initial: 'planning',
  // After dispatch, steering invalidates reads but cannot cancel the receipt obligation.
  on: { redirect: { actions: 'invalidate' } },
  states: {
    planning: {
      on: {
        claim: {
          guard: ({ context, event: { ticket } }) =>
            ticket.revision === context.revision &&
            ticket.parent === context.base &&
            ticket.owner === context.lastOwner + 1,
          actions: assign(
            ({
              event: {
                ticket: { owner, parent, revision },
                step,
                expected,
              },
            }) => ({ lastOwner: owner, head: Object.freeze({ owner, parent, revision, step, expected }) }),
          ),
          target: 'reserved',
        },
      },
    },
    reserved: {
      on: {
        redirect: { actions: ['invalidate', assign({ head: undefined })], target: 'planning' },
        send: {
          guard: ({ context, event: { ticket } }) =>
            ticket.owner === context.head?.owner &&
            ticket.parent === context.base &&
            ticket.revision === context.revision,
          target: 'sending',
        },
      },
    },
    sending: {
      on: {
        receipt: [
          { guard: ({ context, event }) => event.owner !== context.head?.owner },
          {
            guard: ({ event }) => event.outcome === 'unsent',
            actions: assign({ head: undefined }),
            target: 'planning',
          },
          {
            actions: assign(({ event }) => ({
              outcome: event.outcome === 'unknown' ? ('unknown' as const) : ('sent' as const),
            })),
            target: 'verifying',
          },
        ],
      },
    },
    verifying: {
      on: {
        observe: {
          guard: ({ context, event }) => event.owner === context.head?.owner,
          actions: assign(({ context, event }) => ({
            base: event.owner,
            head: undefined,
            outcome: undefined,
            observed: Object.freeze([
              ...context.observed.slice(-11),
              Object.freeze({
                ...context.head!,
                actionId: event.owner,
                outcome: context.outcome!,
                result: event.result,
              }),
            ]),
          })),
          target: 'planning',
        },
      },
    },
  },
});

/** Only a fresh selection can reserve a step. Observations never schedule actions. */
export class Reactions {
  #state = initialTransition(machine)[0];
  get view() {
    const { revision, base } = this.#state.context;
    return { revision, base };
  }
  get head() {
    return this.#state.context.head;
  }
  ticket(): Ticket {
    const { revision, base, lastOwner } = this.#state.context;
    return { revision, parent: base, owner: lastOwner + 1 };
  }
  apply(event: Event): boolean {
    const before = this.#state;
    [this.#state] = transition(machine, before, event);
    return before.context !== this.#state.context || before.value !== this.#state.value;
  }
  context() {
    const { revision, observed, head, outcome } = this.#state.context;
    return { revision, observed, pending: head ? [{ ...head, outcome }] : [] };
  }
  begin({ step, expected }: Pick<Step, 'step' | 'expected'>): number | undefined {
    const ticket = this.ticket();
    if (!this.apply({ type: 'claim', ticket, step, expected })) return;
    return this.apply({ type: 'send', ticket }) ? ticket.owner : undefined;
  }
}
