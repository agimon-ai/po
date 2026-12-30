import type { PoInvocationService } from '@agimon-ai/po-core/pluginAbi';

/** Rootless routes follow the admitting generation without changing API inheritance. */
export function generationSignal(invocation: PoInvocationService): AbortSignal {
  if (!invocation.background) throw new Error('Git routes require a generation lifetime.');
  return invocation.background.signal;
}
