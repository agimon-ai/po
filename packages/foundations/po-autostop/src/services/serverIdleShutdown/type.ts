import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
export interface ServerIdleShutdown {
  hooks: PoHeadlessHook[];
  dispose(this: void): void;
}
