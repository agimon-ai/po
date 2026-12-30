import type { PoModuleLoaderService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { ISpeechPresenceDetector } from '../../types';
import { PCM_BYTES_PER_SAMPLE, PCM_FRAME_BYTES, PCM_SAMPLE_RATE } from '../pcm';

const SHERPA_ONNX_PACKAGE = 'sherpa-onnx-node';
const SILERO_MODEL_FILE = 'silero_vad_v6.2.1.onnx';
/**
 * The one copy of the model, colocated with the browser capture device that
 * also loads it. Node reads the same file from disk, so the segments are
 * spelled out rather than resolved through the browser import.
 */
const SILERO_MODEL_SEGMENTS = [
  'src',
  'extensions',
  'workspaces',
  'sessions',
  '(frontend)',
  'lifecycle',
  '_lib',
  'models',
  SILERO_MODEL_FILE,
];
const SILERO_THRESHOLD = 0.5;
const SILERO_WINDOW_SAMPLES = 512;
const SILERO_WINDOW_BYTES = SILERO_WINDOW_SAMPLES * PCM_BYTES_PER_SAMPLE;
const SILERO_MINIMUM_SPEECH_SECONDS = 0.12;
const SILERO_MINIMUM_SILENCE_SECONDS = 0.1;
const SILERO_MAXIMUM_SPEECH_SECONDS = 30;
const SILERO_BUFFER_SECONDS = 60;
const PCM_VALUE_LIMIT = 32_768;

interface NativeVadConfig {
  sileroVad: {
    model: string;
    threshold: number;
    minSpeechDuration: number;
    minSilenceDuration: number;
    maxSpeechDuration: number;
    windowSize: number;
  };
  sampleRate: number;
  numThreads: number;
  provider: string;
  debug: boolean;
}

interface NativeVad {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  pop(): void;
  reset(): void;
}

interface SherpaOnnxModule {
  Vad: new (configuration: NativeVadConfig, bufferSizeInSeconds: number) => NativeVad;
}

export type SileroPath = Pick<Path.Path, 'dirname' | 'join'>;

export interface SileroModelLookupRuntime {
  readonly existsSync: (filePath: string) => boolean;
  readonly fileURLToPath: (url: string | URL) => string;
  readonly path: SileroPath;
}

export interface SileroRuntime extends SileroModelLookupRuntime {
  readonly moduleLoader: Pick<PoModuleLoaderService, 'createRequire'>;
}

export interface SileroSpeechPresenceDetectorOptions {
  modelPath?: string;
  loadRuntime?: () => SherpaOnnxModule;
  runtime?: SileroRuntime;
}

function requireModelLookupRuntime(runtime: SileroModelLookupRuntime | undefined): SileroModelLookupRuntime {
  if (!runtime) throw new Error('Silero VAD model lookup requires a host fs/path runtime.');
  return runtime;
}

function decodeSherpaOnnxModule(exports: unknown): SherpaOnnxModule {
  if (typeof exports !== 'object' || exports === null || typeof (exports as { Vad?: unknown }).Vad !== 'function')
    throw new Error(`Invalid ${SHERPA_ONNX_PACKAGE} module: missing Vad constructor.`);
  return exports as SherpaOnnxModule;
}

function loadSherpaOnnx(runtime: SileroRuntime | undefined): SherpaOnnxModule {
  if (!runtime?.moduleLoader) throw new Error('Silero VAD requires a host module loader runtime.');
  return runtime.moduleLoader.createRequire(new URL(import.meta.url))(SHERPA_ONNX_PACKAGE, decodeSherpaOnnxModule);
}

export function findSileroVadModelPath(importFileUrl: string | URL, runtime?: SileroModelLookupRuntime): string {
  const host = requireModelLookupRuntime(runtime);
  const url = typeof importFileUrl === 'string' ? new URL(importFileUrl) : importFileUrl;
  let directory = host.path.dirname(host.fileURLToPath(url));
  while (true) {
    const candidate = host.path.join(directory, ...SILERO_MODEL_SEGMENTS);
    if (host.existsSync(candidate)) return candidate;
    const parent = host.path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(`Silero VAD model is missing: ${SILERO_MODEL_FILE}`);
}

export class SileroSpeechPresenceDetector implements ISpeechPresenceDetector {
  private readonly nativeVad: NativeVad;
  private readonly pcmWindow = new Uint8Array(SILERO_WINDOW_BYTES);
  private readonly samples = new DataView(this.pcmWindow.buffer);
  private readonly floatWindow = new Float32Array(SILERO_WINDOW_SAMPLES);
  private bufferedBytes = 0;
  private speechDetected = false;

  public constructor(options: SileroSpeechPresenceDetectorOptions = {}) {
    const model = options.modelPath ?? findSileroVadModelPath(import.meta.url, options.runtime);
    const runtime = options.loadRuntime ? options.loadRuntime() : loadSherpaOnnx(options.runtime);
    this.nativeVad = new runtime.Vad(
      {
        sileroVad: {
          model,
          threshold: SILERO_THRESHOLD,
          minSpeechDuration: SILERO_MINIMUM_SPEECH_SECONDS,
          minSilenceDuration: SILERO_MINIMUM_SILENCE_SECONDS,
          maxSpeechDuration: SILERO_MAXIMUM_SPEECH_SECONDS,
          windowSize: SILERO_WINDOW_SAMPLES,
        },
        sampleRate: PCM_SAMPLE_RATE,
        numThreads: 1,
        provider: 'cpu',
        debug: false,
      },
      SILERO_BUFFER_SECONDS,
    );
  }

  public push(frame: Uint8Array): boolean {
    if (frame.length !== PCM_FRAME_BYTES) throw new Error(`Silero VAD requires ${PCM_FRAME_BYTES}-byte PCM frames`);
    let frameOffset = 0;
    while (frameOffset < frame.length) {
      const copiedBytes = Math.min(SILERO_WINDOW_BYTES - this.bufferedBytes, frame.length - frameOffset);
      this.pcmWindow.set(frame.subarray(frameOffset, frameOffset + copiedBytes), this.bufferedBytes);
      this.bufferedBytes += copiedBytes;
      frameOffset += copiedBytes;
      if (this.bufferedBytes === SILERO_WINDOW_BYTES) this.processWindow();
    }
    return this.speechDetected;
  }

  public reset(): void {
    this.nativeVad.reset();
    this.bufferedBytes = 0;
    this.speechDetected = false;
  }

  private processWindow(): void {
    for (let sample = 0; sample < SILERO_WINDOW_SAMPLES; sample += 1)
      this.floatWindow[sample] = this.samples.getInt16(sample * PCM_BYTES_PER_SAMPLE, true) / PCM_VALUE_LIMIT;
    this.nativeVad.acceptWaveform(this.floatWindow);
    this.speechDetected = this.nativeVad.isDetected();
    while (!this.nativeVad.isEmpty()) this.nativeVad.pop();
    this.bufferedBytes = 0;
  }
}
