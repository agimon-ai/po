import type { Context } from '@agimon-ai/po-contract/context';

/**
 * The part of a transport registry value that `registryReader` reads: its current composition and its observation.
 * Structural, so any registry value with this shape satisfies it.
 */
export interface RegistryValue<T> {
  readonly value: T;
  observe(
    follower: { advance(call: { readonly kind: string }): void; end(): void },
    context: Context,
  ): { detach(): void };
}
