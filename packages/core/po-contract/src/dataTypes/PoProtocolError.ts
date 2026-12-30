import { Data } from 'effect';

// The package ships CJS and ESM builds, so one process can hold two copies of this class. The global brand lets
// either copy recognise the other's errors.
const PO_PROTOCOL_ERROR = Symbol.for('po/protocol-error');

/** A Po protocol error. `code` crosses the link; so does `message`. */
export class PoProtocolError extends Data.TaggedError('PoProtocolError')<{
  readonly code: string;
  readonly message: string;
  readonly reason?: string;
}> {
  readonly [PO_PROTOCOL_ERROR] = true;
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== PoProtocolError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return typeof value === 'object' && value !== null && PO_PROTOCOL_ERROR in value;
  }
}
