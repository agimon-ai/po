/** Cancellation for a single service call, supplied by its caller. */
export interface PoInvocationSignal {
  readonly signal: AbortSignal;
}

/** Pass only operations authorized for this call. Never retain them in workspace state. */
export type PoInvocationCapabilities<T extends object> = Readonly<T> & PoInvocationSignal;
