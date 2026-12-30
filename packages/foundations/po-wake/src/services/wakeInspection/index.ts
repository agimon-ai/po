import type { WakeInspection, WakeInspectionOptions } from './type';

/** The parent still intersects these requests with live capabilities on every call. */
export function wakeInspection(options?: WakeInspectionOptions): WakeInspection {
  const tools = new Set(['read', 'grep', 'find', 'ls', 'discover', 'exec']);
  return {
    discoverForkReads: options?.includeIntelligence ? 'steering' : 'standard',
    beforeTool: ({ toolName, args }) => {
      if (!tools.has(toolName) || args.background === true) {
        return { block: { reason: 'Private evaluation permits only foreground reads.' } };
      }
      if (options?.verifyBeforeTool) {
        return Promise.resolve(options.verifyBeforeTool()).then(
          (ok) => (ok ? {} : { block: { reason: 'Private evaluation authority or evidence changed.' } }),
          () => ({ block: { reason: 'Private evaluation authority or evidence check failed.' } }),
        );
      }
      return {};
    },
  };
}
