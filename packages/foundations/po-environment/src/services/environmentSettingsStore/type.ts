import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
export type SettingsExecutor = ScopedPoDbTransaction;

export interface SettingsStorage {
  transaction<T>(work: (executor: SettingsExecutor) => Promise<T>): Promise<T>;
  requireProfile(executor: SettingsExecutor, profileId: string): Promise<void>;
}
