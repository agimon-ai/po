import type { PoClientMetadata } from './clientMetadata';

export interface PoClientDevice {
  deviceId: string;
  deviceName: string;
  nameUpdatedAt: number;
  clientKind: PoClientMetadata['clientKind'];
  browser?: string;
  platform?: string;
  firstSeen: number;
  lastSeen: number;
}
export interface PoClientDeviceRegistry {
  list(): Promise<PoClientDevice[]>;
  get(deviceId: string): Promise<PoClientDevice | undefined>;
  observe(metadata: PoClientMetadata): Promise<PoClientDevice>;
  rename(deviceId: string, name: unknown): Promise<PoClientDevice | undefined>;
  flush(): Promise<void>;
}
export interface PoClientDeviceStorage {
  load(): Promise<PoClientDevice[]>;
  save(records: PoClientDevice[]): Promise<void>;
}
