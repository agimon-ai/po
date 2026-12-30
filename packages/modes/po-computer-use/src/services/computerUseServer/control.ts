import type { ComputerControlReview } from '@agimon-ai/po-core/liveDesktop';
import { assign, initialTransition, setup, transition } from 'xstate';

type Mode = 'main' | 'fast';
type Receipt = 'sent' | 'unknown' | 'notSent';
type Grant = { readonly mode: Mode; readonly generation: number; readonly activation?: string };
type Control = Grant & { readonly command: number };
const machine = setup({
  types: {
    context: {} as Control,
    events: {} as
      | { type: 'bind'; mode: Mode; activation?: string }
      | { type: 'send'; grant: Control }
      | { type: 'receipt'; command: number; outcome: Receipt }
      | { type: 'observe'; command: number },
  },
}).createMachine({
  context: { mode: 'main', generation: 0, command: 0 },
  initial: 'ready',
  on: {
    // Rebinding invalidates plans, not a native write or its outstanding receipt.
    bind: {
      actions: assign(({ context, event }) => ({
        mode: event.mode,
        activation: event.activation,
        generation: context.generation + 1,
      })),
    },
  },
  states: {
    ready: {
      on: {
        send: {
          guard: ({ context, event }) =>
            context.command === event.grant.command &&
            context.generation === event.grant.generation &&
            context.mode === event.grant.mode &&
            !!context.activation,
          actions: assign({ command: ({ context }) => context.command + 1 }),
          target: 'sending',
        },
      },
    },
    sending: {
      on: {
        receipt: [
          { guard: ({ context, event }) => context.command !== event.command },
          { guard: ({ event }) => event.outcome === 'notSent', target: 'ready' },
          { guard: ({ event }) => event.outcome === 'unknown', target: 'reconcile' },
          { target: 'verify' },
        ],
      },
    },
    verify: { on: { observe: { guard: ({ context, event }) => context.command === event.command, target: 'ready' } } },
    reconcile: {
      on: { observe: { guard: ({ context, event }) => context.command === event.command, target: 'ready' } },
    },
  },
});

type ReviewReceipt = Awaited<ReturnType<ComputerControlReview['commit']>>;

/** All accesses run under desktopWriter. A concurrent join therefore sees the
 * settled receipt, never an intermediate dispatch or an abandoned reservation. */
export class ReviewOperations {
  readonly receipts = new Map<string, { identity: string; result: ReviewReceipt }>();
  // Only exact original target + desired value evidence can clear a field fence.
  readonly unresolved = new Map<string, string | null>();
}

/** Per-session authority and receipt ledger. Only reads started after a receipt can retire it.
 * Reading does not assert success or replay anything. Device serialization is shared by desktopWriter. */
export class ComputerControl {
  readonly operations = new ReviewOperations();
  #state = initialTransition(machine)[0];
  bind(mode: Mode, activation?: string, force = false): Control {
    const current = this.#state.context;
    if (force || current.mode !== mode || current.activation !== activation)
      [this.#state] = transition(machine, this.#state, { type: 'bind', mode, activation });
    return this.#state.context;
  }
  current(grant: Grant): boolean {
    return grant.generation === this.#state.context.generation && !!grant.activation;
  }
  begin(grant: Control): number | undefined {
    if (!this.#state.matches('ready')) return;
    [this.#state] = transition(machine, this.#state, { type: 'send', grant });
    return this.#state.matches('sending') ? this.#state.context.command : undefined;
  }
  received(command: number, outcome: Receipt): void {
    [this.#state] = transition(machine, this.#state, { type: 'receipt', command, outcome });
  }
  capture(): () => void {
    const before = this.#state;
    return () => {
      if (before !== this.#state || before.matches('sending')) return;
      [this.#state] = transition(machine, this.#state, { type: 'observe', command: before.context.command });
    };
  }
}
