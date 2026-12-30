import type { VaultEnvironmentSlotProps } from '@agimon-ai/po-vault';

/** Settings passes callbacks as standalone props, not methods on a session runtime. */
export type EnvironmentSlotProps = { [K in keyof VaultEnvironmentSlotProps]: VaultEnvironmentSlotProps[K] };
