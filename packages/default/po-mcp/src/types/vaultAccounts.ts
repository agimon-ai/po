import type { VaultAccountsSlotProps } from '@agimon-ai/po-vault';

export type Accounts = { [K in keyof VaultAccountsSlotProps]: VaultAccountsSlotProps[K] };
