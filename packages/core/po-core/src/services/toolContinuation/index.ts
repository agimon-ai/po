import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import type { PoHeadlessToolContinuation, PoHeadlessToolResult } from '../../schemas/headless';
import type { DirectHarnessRuntimeOptions } from '../../types/server/directHarnessRuntime';

// Description refreshes rebuild native adapters, but retain the host's registration-specific execute wrapper.
const registrations = new WeakMap<object, object>();

export function bindContinuationRegistration<T extends object>(adapter: T, tool: { readonly execute: object }): T {
  registrations.set(adapter, tool.execute);
  return adapter;
}

export function sameContinuationRegistration(previous: object, current: object): boolean {
  const registration = registrations.get(previous);
  return registration !== undefined && registration === registrations.get(current);
}
/** The array is an envelope. Its ordinary string-command stages are admitted separately. */
export function isBashSequenceEnvelope(toolName: string, args: unknown): boolean {
  return (
    toolName === 'bash' &&
    typeof args === 'object' &&
    args !== null &&
    Array.isArray((args as Record<string, unknown>).command)
  );
}

/** Retains policy, not an execution lane or an originating tool-call abort signal. */
export function createToolContinuation(options: {
  toolName: string;
  parameters: TSchema;
  assertAvailable(): void;
  authorize?(): void | Promise<void>;
  beforeTool?: DirectHarnessRuntimeOptions['beforeTool'];
  afterTool?: DirectHarnessRuntimeOptions['afterTool'];
  lifecycleSignal?: AbortSignal;
}): PoHeadlessToolContinuation {
  const detached = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const context = (signal?: AbortSignal) => {
    const signals = [options.lifecycleSignal, signal].filter((item): item is AbortSignal => item !== undefined);
    const combined = signals.length ? AbortSignal.any(signals) : undefined;
    combined?.throwIfAborted();
    options.assertAvailable();
    return combined ? withAbortSignal(combined, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  };
  const validate = (request: { toolCallId: string; toolName: string; args: Record<string, unknown> }) => {
    if (request.toolName !== options.toolName || typeof request.toolCallId !== 'string' || !request.toolCallId.trim())
      throw new Error('Tool continuation identity is invalid.');
    // Bash hooks keep scalar stage inputs; the agent-facing schema accepts only arrays.
    const args =
      request.toolName === 'bash' && typeof request.args.command === 'string'
        ? { ...request.args, command: [request.args.command] }
        : request.args;
    if (!Value.Check(options.parameters, args) || isBashSequenceEnvelope(request.toolName, request.args))
      throw new Error('Tool continuation requires valid single-command arguments.');
  };
  return {
    async admit(request) {
      const execution = context(request.signal);
      validate(request);
      await options.authorize?.();
      context(request.signal);
      const args = detached(request.args);
      const patch = await options.beforeTool?.(
        {
          toolCallId: request.toolCallId,
          toolName: options.toolName,
          args: args as never,
        },
        execution,
      );
      context(request.signal);
      // The code lets the caller report a policy block apart from every other failure, without reading the reason.
      if (patch?.block) throw Object.assign(new Error(patch.block.reason), { code: 'approval_denied' });
      const admitted = detached(patch?.args ?? args);
      validate({ ...request, args: admitted });
      await options.authorize?.();
      context(request.signal);
      return admitted;
    },
    async finalize(request): Promise<PoHeadlessToolResult> {
      const execution = context(request.signal);
      validate(request);
      await options.authorize?.();
      context(request.signal);
      const result = detached(request.result);
      const patch = await options.afterTool?.(
        {
          toolCallId: request.toolCallId,
          toolName: options.toolName,
          args: detached(request.args) as never,
          content: result.content as never,
          ...(result.details === undefined ? {} : { details: result.details as never }),
          isError: result.isError === true,
        },
        execution,
      );
      context(request.signal);
      if (patch?.terminate) throw new Error('Tool result policy terminated the continuation.');
      const rewritten = patch && ('content' in patch || 'details' in patch || 'isError' in patch);
      const { structuredContent, _meta, ...publicResult } = result;
      return detached({
        ...publicResult,
        ...(rewritten ? {} : { structuredContent, _meta }),
        ...(patch?.content === undefined ? {} : { content: patch.content }),
        ...(patch && 'details' in patch ? { details: patch.details } : {}),
        ...(patch?.isError === undefined ? {} : { isError: patch.isError }),
      });
    },
  };
}
