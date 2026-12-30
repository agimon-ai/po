import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Context, Effect, References } from 'effect';

export type McpRunner = Pick<PoInvocation['Service'], 'runExit'>;

/** Shared standalone fallback when no host-admitted PoInvocation runner is supplied. */
export const standaloneMcpRunner: McpRunner = {
  runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')),
};

export function resolveMcpRunner(runner?: McpRunner): McpRunner {
  return runner ?? standaloneMcpRunner;
}
