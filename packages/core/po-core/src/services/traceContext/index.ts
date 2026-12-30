import { type PoTraceContext, validatedTraceContext } from '@agimon-ai/po-contract/context';

export { validatedTraceContext } from '@agimon-ai/po-contract/context';

/** Copies `headers` carrying only `context` (else their own validated traceparent), never tracestate or baggage. */
export function withValidatedTraceHeaders(headers: Headers, context?: PoTraceContext): Headers {
  const forwarded = context ?? validatedTraceContext(headers.get('traceparent'));
  const next = new Headers(headers);
  for (const name of ['traceparent', 'tracestate', 'baggage']) next.delete(name);
  if (forwarded !== undefined) next.set('traceparent', forwarded.traceparent);
  return next;
}
