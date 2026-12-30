import type { SpeechPresenceDetector, SpeechPresenceWindow } from '../types/clientCaptureActivity';
import {
  SpeechWorkerClient,
  WorkerResponseTimeoutError,
  type SpeechWorker as SpeechWorkerPort,
} from './speechWorkerClient';

export type SpeechWorker = SpeechWorkerPort;

export class BrowserSpeechPresenceDetector extends SpeechWorkerClient implements SpeechPresenceDetector {
  public async initialize(modelUrl: string): Promise<void> {
    const result = await this.request({ type: 'initialize', modelUrl });
    if (result !== true) {
      const error = new Error('Silero worker returned an invalid initialization response.');
      this.failTerminal(error);
      throw error;
    }
  }

  public async push(pcm: Uint8Array): Promise<readonly SpeechPresenceWindow[]> {
    const generation = this.generation;
    const owned = new Uint8Array(pcm);
    let result: unknown;
    try {
      result = await this.request({ type: 'push', pcm: owned.buffer }, [owned.buffer]);
    } catch (error) {
      if (error instanceof WorkerResponseTimeoutError) return [];
      throw error;
    }
    if (generation !== this.generation) return [];
    if (!Array.isArray(result)) throw new Error('Silero worker returned invalid speech windows.');
    return result as SpeechPresenceWindow[];
  }

  public async reset(): Promise<void> {
    this.generation += 1;
    await this.request({ type: 'reset' });
  }
}
