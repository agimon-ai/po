import { Tracer } from 'effect';

export type TraceCarrier = Record<string, string>;
export type PoTraceContext = { readonly traceparent: string };

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;

/** Accepts only a valid W3C traceparent and never forwards tracestate or baggage. */
export function validatedTraceContext(value: unknown): PoTraceContext | undefined {
  if (typeof value !== 'string') return undefined;
  const match = TRACEPARENT.exec(value);
  if (!match || /^0+$/u.test(match[1] ?? '') || /^0+$/u.test(match[2] ?? '')) return undefined;
  return { traceparent: value };
}

/** Restores only validated W3C version-00 parents, with legacy sampling semantics. */
export function spanFromTraceContext(carrier: unknown): Tracer.ExternalSpan | undefined {
  if (typeof carrier !== 'object' || carrier === null || !('traceparent' in carrier)) return undefined;
  const [, traceId, spanId, flags] = validatedTraceContext(carrier.traceparent)?.traceparent.split('-') ?? [];
  return traceId && spanId ? Tracer.externalSpan({ traceId, spanId, sampled: flags === '01' }) : undefined;
}

/** Persist only the W3C carrier, never the native span object or baggage. */
export function spanTraceContext(span: Tracer.AnySpan | undefined): PoTraceContext | undefined {
  if (span === undefined) return undefined;
  return validatedTraceContext(`00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`);
}
