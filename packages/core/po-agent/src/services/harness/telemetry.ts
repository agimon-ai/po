import { createContextKey, type Context } from '@agimon-ai/po-contract/context';
import { Context as EffectContext, Effect, Exit, Metric, Option, type Tracer } from 'effect';

export const harnessTracer = createContextKey<Tracer.Tracer>('agent/harness/tracer');

const reports = Metric.counter('pi.durable.reports', { incremental: true, description: 'Reports by kind.' });
const active = Metric.counter('pi.durable.tasks.active', { description: 'Live tasks held by the Harness.' });
const duration = Metric.histogram('pi.durable.phase.duration', {
  description: 'Duration in milliseconds of one phase and its decision commit.',
  boundaries: Metric.exponentialBoundaries({ start: 1, factor: 4, count: 10 }),
});

export function recordReport(type: string): void {
  Effect.runSync(Metric.update(Metric.withAttributes(reports, { type }), 1));
}
export function countActive(task: string, delta: 1 | -1): void {
  Effect.runSync(Metric.update(Metric.withAttributes(active, { task }), delta));
}
export function recordPhase(task: string, phase: string, outcome: string, elapsed: number): void {
  Effect.runSync(Metric.update(Metric.withAttributes(duration, { task, phase, outcome }), elapsed));
}

const nowNanos = (): bigint => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));

/** Telemetry must never change the business result or cause work to run twice. */
function bestEffort(action: () => void): void {
  try {
    action();
  } catch {
    // A defective telemetry binding is not a failure of the traced operation.
  }
}

export function spanAttributes(span: Tracer.AnySpan | undefined, attributes: Record<string, unknown>): void {
  if (span?._tag !== 'Span') return;
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) bestEffort(() => span.attribute(key, value));
  }
}

export function addSpanLink(span: Tracer.Span, linked: Tracer.AnySpan): void {
  bestEffort(() => span.addLinks([{ span: linked, attributes: {} }]));
}

export function spanEvent(context: Context, name: string, attributes?: Record<string, unknown>): void {
  const span = context.span;
  if (span?._tag === 'Span') bestEffort(() => span.event(name, nowNanos(), attributes));
}

/** Open and close a native span at a Promise boundary without changing cancellation or rejection semantics. */
export async function inSpan<A>(
  tracer: Tracer.Tracer | undefined,
  name: string,
  options: {
    readonly parent?: Tracer.AnySpan;
    readonly links?: readonly Tracer.SpanLink[];
    readonly attributes?: Record<string, unknown>;
  },
  work: (span: Tracer.Span | undefined, fail: (type: string) => void) => A | Promise<A>,
): Promise<A> {
  let span: Tracer.Span | undefined;
  bestEffort(() => {
    span = tracer?.span({
      name,
      parent: Option.fromUndefinedOr(options.parent),
      links: [...(options.links ?? [])],
      annotations: EffectContext.empty(),
      startTime: nowNanos(),
      kind: 'internal',
      root: options.parent === undefined,
      sampled: options.parent?.sampled ?? true,
    });
  });
  spanAttributes(span, options.attributes ?? {});
  let exit: Exit.Exit<void, Error> = Exit.void;
  const fail = (type: string): void => {
    const diagnostic = new Error(type);
    diagnostic.name = type;
    diagnostic.stack = type;
    exit = Exit.fail(diagnostic);
  };
  try {
    return await work(span, fail);
  } catch (error) {
    fail('operation_failed');
    throw error;
  } finally {
    bestEffort(() => span?.end(nowNanos(), exit));
  }
}
