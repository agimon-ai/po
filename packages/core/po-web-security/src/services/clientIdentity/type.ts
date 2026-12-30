export interface IdentityRecord {
  deviceId: string;
  instanceId?: string;
  deviceName: string;
  nameUpdatedAt: number;
}

export interface ClientIdentity<T extends IdentityRecord> {
  current(): T;
  persistent(): boolean;
  updateName(name: unknown, nameUpdatedAt?: number): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export interface ClientIdentityOptions<T extends IdentityRecord> {
  initial: T;
  read(): Promise<unknown>;
  write(metadata: T): Promise<void>;
  parse(value: unknown): T | undefined;
  normalizeName(value: unknown): string | undefined;
  now(): number;
  /** Serializes initialization and read/merge/write across all storage owners. */
  exclusive<R>(operation: () => Promise<R>): Promise<R>;
}

export interface BrowserIdentityOptions<T extends IdentityRecord> extends Omit<
  ClientIdentityOptions<T>,
  'read' | 'write' | 'exclusive'
> {
  localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  randomId(): string;
  isToken(value: unknown): boolean;
  exclusive<R>(key: string, operation: () => Promise<R>): Promise<R>;
  /** Holds an exclusive instance claim until the page exits. False means a cloned tab owns it. */
  claimInstance(id: string): Promise<boolean>;
  onStorage(listener: () => void): () => void;
}
