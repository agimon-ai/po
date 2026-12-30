import { Effect, Equal, SubscriptionRef } from 'effect';

export interface DiReactiveSnapshot<T> {
  readonly generation: number;
  readonly dataRevision: number;
  readonly value: T;
}

// Mutable built-ins such as Map remain writable even after Object.freeze.
function freeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('Reactive data must contain only plain records, arrays and primitives');
  }
  Object.freeze(value);
  for (const child of Object.values(value)) freeze(child);
}

function snapshot<T>(generation: number, dataRevision: number, input: T): DiReactiveSnapshot<T> {
  const value = structuredClone(input);
  freeze(value);
  return Object.freeze({ generation, dataRevision, value });
}

export class DiReactiveCell<T> {
  readonly #ref: SubscriptionRef.SubscriptionRef<DiReactiveSnapshot<T>>;
  constructor(
    generation: number,
    initial: T,
    private readonly equals: (a: T, b: T) => boolean = Equal.equals,
  ) {
    this.#ref = Effect.runSync(SubscriptionRef.make(snapshot(generation, 0, initial)));
  }

  get changes() {
    return SubscriptionRef.changes(this.#ref);
  }
  read() {
    return SubscriptionRef.getUnsafe(this.#ref);
  }

  commit(generation: number, value: T, expectedRevision?: number): boolean {
    const current = this.read();
    if (
      generation !== current.generation ||
      (expectedRevision !== undefined && expectedRevision !== current.dataRevision)
    )
      return false;
    const next = snapshot(generation, current.dataRevision + 1, value);
    return !this.equals(current.value, next.value) && this.#publish(current, next);
  }

  replace(expectedGeneration: number, generation: number, initial: T): boolean {
    const current = this.read();
    return (
      current.generation === expectedGeneration &&
      generation > expectedGeneration &&
      this.#publish(current, snapshot(generation, 0, initial))
    );
  }

  #publish(current: DiReactiveSnapshot<T>, next: DiReactiveSnapshot<T>): boolean {
    // Cloning and equality can invoke application code that replaced this owner.
    if (current !== this.read()) return false;
    Effect.runSync(SubscriptionRef.set(this.#ref, next));
    return true;
  }
}
