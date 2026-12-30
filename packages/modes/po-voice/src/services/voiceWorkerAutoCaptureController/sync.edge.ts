import type { VoiceWorkerClientOptions } from '../voiceWorkerClient/sync';

export function defaultSpoolDirectory(): string {
  return '';
}
export function defaultClient(_options: VoiceWorkerClientOptions): never {
  throw new Error('Voice requires an injected capture client.');
}
export function defaultTelemetry(): never {
  throw new Error('Voice requires injected session telemetry.');
}
