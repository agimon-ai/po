import { buildContribution, type PoEffectContribution, type PoEffectSurface } from '@agimon-ai/po-core/pluginAbi';
import { Context, Effect, Exit, Scope } from 'effect';

/** Builds an Effect (a root's build) in a caller-held scope, so the test decides when its finalizers run. */
export async function openEffect<A, E, R>(build: Effect.Effect<A, E, R>, context: Context.Context<unknown>) {
  const scope = Effect.runSync(Scope.make());
  const value = await Effect.runPromise(
    build.pipe(Scope.provide(scope), Effect.provideContext(context as Context.Context<never>)) as Effect.Effect<A, E>,
  );
  return { value, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

/** Builds a routed surface's declaration with the given services. */
export function buildSurface<TDeclaration>(
  surface: PoEffectContribution<PoEffectSurface, TDeclaration, unknown, unknown>,
  context: Context.Context<unknown>,
): Promise<TDeclaration> {
  return Effect.runPromise(buildContribution(surface, context as Context.Context<never>)) as Promise<TDeclaration>;
}
