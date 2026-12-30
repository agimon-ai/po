import type { ResolvedVoiceConfig, VoiceTtsConfig } from '@agimon-ai/po-config';
import type { PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Context, Deferred, Effect } from 'effect';

import {
  rethrowVoiceCause,
  type VoiceBoundaryFailure,
  voiceBoundaryFailure,
} from '../../dataTypes/voiceBoundaryFailure';
import { VoiceProcessError } from '../../dataTypes/voiceServiceErrors';
import {
  type AudioAnalysis,
  type BinaryProcessStartOptions,
  type BinaryRunningProcess,
  type IAudioAnalyzer,
  type IAudioRecorder,
  type IBinaryProcessSpawner,
  type IClock,
  type IExecutableResolver,
  type IPcmAudioRecorder,
  type IProcessSpawner,
  type ITemporaryWorkspace,
  type ITtsAdapter,
  type LiveRecordingHandle,
  type ProcessResult,
  type ProcessStartOptions,
  type RecordingHandle,
  type RunningProcess,
  type TtsPlayback,
  type TtsPlaybackOutcome,
  type TtsPlaybackReference,
  type TtsPlaybackResult,
  type TtsSpeakRequest,
} from '../../types';
import type { ClientNarrationSynthesizer } from '../clientMedia';
import { encodePcm16Wav, PcmFrameAssembler } from '../pcm';
import { audioView, copyAudio, readFourCC } from '../voiceBytes';

const SAMPLE_RATE = '16000';
const STOP_GRACE_MS = 1_500;
const FFMPEG_BINARY = 'ffmpeg';
const RECORDING_FILE = 'recording.wav';
const MACOS_SAY_BINARY = '/usr/bin/say';
const MACOS_SAY_FALLBACK = 'say';
const MACOS_PLATFORM = 'darwin';
const MACOS_SAY_AUDIO_FILE = 'narration.wav';
const MACOS_SAY_PCM_FORMAT = 'LEI16@16000';
const MACOS_RECORDING_ONLY_ERROR = 'Voice recording is supported on macOS only';
const INTERRUPT_SIGNAL = 'SIGINT';
const TERMINATE_SIGNAL = 'SIGTERM';
const KILL_SIGNAL = 'SIGKILL';
const FFMPEG_INPUT_OPTIONS = ['-hide_banner', '-loglevel', 'error', '-f', 'avfoundation', '-i'] as const;
// Browser capture requests speech cleanup from getUserMedia. Apply conservative conditioning here so
// standalone macOS capture does not feed raw room rumble, steady noise, and low gain into ASR.
const FFMPEG_SPEECH_FILTER = 'highpass=f=80,afftdn=nr=10:nf=-40:tn=1,speechnorm';
const FFMPEG_PCM_OPTIONS = [
  '-af',
  FFMPEG_SPEECH_FILTER,
  '-ac',
  '1',
  '-ar',
  SAMPLE_RATE,
  '-c:a',
  'pcm_s16le',
  '-y',
] as const;
const FFMPEG_RAW_PCM_OPTIONS = [
  '-af',
  FFMPEG_SPEECH_FILTER,
  '-ac',
  '1',
  '-ar',
  SAMPLE_RATE,
  '-c:a',
  'pcm_s16le',
  '-f',
  's16le',
  'pipe:1',
] as const;
const PCM_CHANNELS = 1;
const PCM_BITS_PER_SAMPLE = 16;
const PCM_VALUE_LIMIT = 32_768;
const ANALYSIS_FRAME_MS = 20;
const DBFS_SCALE = 20;
const VOICED_DBFS_THRESHOLD = -50;
const MINIMUM_VOICED_MS = 200;
export { SystemClock } from '../clock';

type HostRuntimeShape = Context.Service.Shape<typeof PO_HOST_RUNTIME_CONTRACT>;
export type HostExtendedProcessSpawner = NonNullable<HostRuntimeShape['spawnExtendedProcess']>;
export type HostExtendedRawProcess = ReturnType<HostExtendedProcessSpawner>;
export type HostSpoolFiles = NonNullable<HostRuntimeShape['privateSpoolFiles']>;

export interface VoiceInfrastructureRuntime {
  readonly spoolFiles?: HostSpoolFiles;
  readonly spawnExtendedProcess?: HostExtendedProcessSpawner;
  readonly platform?: string;
}

export interface ExecutableResolverRuntime {
  readonly join: (...segments: readonly string[]) => string;
  readonly pathDelimiter?: string;
  readonly assertExecutable?: (filePath: string) => void;
}

export type TemporaryWorkspaceFiles = Pick<
  HostSpoolFiles,
  'createPrivateTempDirectory' | 'join' | 'writePrivateFile' | 'removeDirectory'
>;

export type FfmpegRecorderFiles = Pick<HostSpoolFiles, 'exists' | 'join'>;

export type MacOsSaySynthesizerFiles = Pick<
  HostSpoolFiles,
  'createPrivateTempDirectory' | 'join' | 'chmodPrivateFile' | 'readBytes' | 'removeDirectory'
>;

export class ExecutableResolver implements IExecutableResolver {
  public constructor(
    private readonly searchPath = '',
    private readonly runtime?: ExecutableResolverRuntime,
  ) {}
  resolve(configured: string | undefined, fallback: string): string {
    const runtime = this.runtime;
    if (!runtime?.assertExecutable) {
      throw new Error('Executable resolution requires host filesystem access.');
    }
    if (configured) {
      runtime.assertExecutable(configured);
      return configured;
    }
    const delimiter = runtime.pathDelimiter ?? ':';
    let lastAccessError: unknown;
    for (const directory of this.searchPath.split(delimiter)) {
      const candidate = runtime.join(directory, fallback);
      try {
        runtime.assertExecutable(candidate);
        return candidate;
      } catch (error) {
        lastAccessError = error;
      }
    }
    throw new Error(`Required executable not found on PATH: ${fallback}`, { cause: lastAccessError });
  }
}
function startProcess(
  spawnExtendedProcess: HostExtendedProcessSpawner | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  executable: string,
  args: readonly string[],
  options: ProcessStartOptions = {},
): RunningProcess {
  if (!spawnExtendedProcess) {
    throw new Error('Voice process execution requires host subprocess support.');
  }
  const child = spawnExtendedProcess(executable, [...args], {
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdoutDecoder = new TextDecoder();
  const stderrDecoder = new TextDecoder();
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Uint8Array) => {
    stdout += stdoutDecoder.decode(chunk, { stream: true });
  });
  child.stderr?.on('data', (chunk: Uint8Array) => {
    stderr += stderrDecoder.decode(chunk, { stream: true });
  });
  const completion = observeProcess(child, options.signal, (code) => ({
    code,
    stdout: stdout + stdoutDecoder.decode(),
    stderr: stderr + stderrDecoder.decode(),
  }));
  return { completion, signal: (signal) => sendProcessSignal(child, signal) };
}

type HostProcessSignal = NonNullable<Parameters<HostExtendedRawProcess['kill']>[0]>;
const HOST_PROCESS_SIGNALS: readonly string[] = Object.freeze<HostProcessSignal[]>([
  'SIGINT',
  'SIGTERM',
  'SIGKILL',
  'SIGHUP',
  'SIGQUIT',
  'SIGUSR1',
  'SIGUSR2',
]);
function sendProcessSignal(child: HostExtendedRawProcess, signal: string): boolean {
  return HOST_PROCESS_SIGNALS.includes(signal) ? child.kill(signal as HostProcessSignal) : false;
}

export class NodeProcessSpawner implements IProcessSpawner {
  public constructor(private readonly spawnExtendedProcess?: HostExtendedProcessSpawner) {}
  start(executable: string, args: readonly string[], options: ProcessStartOptions = {}): RunningProcess {
    return startProcess(this.spawnExtendedProcess, {}, executable, args, options);
  }
  async run(executable: string, args: readonly string[], options: ProcessStartOptions = {}): Promise<ProcessResult> {
    return this.start(executable, args, options).completion;
  }
}

export class SessionProcessSpawner extends NodeProcessSpawner {
  constructor(
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
    private readonly sessionSpawnExtendedProcess?: HostExtendedProcessSpawner,
  ) {
    super(sessionSpawnExtendedProcess);
  }

  override start(executable: string, args: readonly string[], options: ProcessStartOptions = {}): RunningProcess {
    return startProcess(this.sessionSpawnExtendedProcess, this.environment, executable, args, options);
  }
}
function startBinaryProcess(
  spawnExtendedProcess: HostExtendedProcessSpawner | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  executable: string,
  args: readonly string[],
  options: BinaryProcessStartOptions = {},
): BinaryRunningProcess {
  if (!spawnExtendedProcess) {
    throw new Error('Voice process execution requires host subprocess support.');
  }
  const child = spawnExtendedProcess(executable, [...args], {
    env: environment,
    stdio: [options.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const stderrDecoder = new TextDecoder();
  let stderr = '';
  let stdinError = '';
  child.stderr?.on('data', (chunk: Uint8Array) => {
    stderr += stderrDecoder.decode(chunk, { stream: true });
  });
  child.stdin?.on('error', (error: Error) => {
    stdinError = error.message;
  });
  const completion = observeProcess(child, options.signal, (code) => ({
    code,
    stdout: '',
    stderr: [stderr + stderrDecoder.decode(), stdinError].filter(Boolean).join('\n'),
  }));
  return {
    completion,
    signal: (signal) => sendProcessSignal(child, signal),
    onStdout: (listener) => {
      child.stdout?.on('data', listener);
      return () => child.stdout?.off('data', listener);
    },
    writeStdin: (data) => child.stdin?.write(data) ?? false,
    closeStdin: () => {
      child.stdin?.end();
    },
  };
}

export class NodeBinaryProcessSpawner implements IBinaryProcessSpawner {
  public constructor(private readonly spawnExtendedProcess?: HostExtendedProcessSpawner) {}
  start(executable: string, args: readonly string[], options: BinaryProcessStartOptions = {}): BinaryRunningProcess {
    return startBinaryProcess(this.spawnExtendedProcess, {}, executable, args, options);
  }
}

export class SessionBinaryProcessSpawner extends NodeBinaryProcessSpawner {
  constructor(
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
    private readonly sessionSpawnExtendedProcess?: HostExtendedProcessSpawner,
  ) {
    super(sessionSpawnExtendedProcess);
  }

  override start(
    executable: string,
    args: readonly string[],
    options: BinaryProcessStartOptions = {},
  ): BinaryRunningProcess {
    return startBinaryProcess(this.sessionSpawnExtendedProcess, this.environment, executable, args, options);
  }
}
export class TemporaryWorkspace implements ITemporaryWorkspace {
  public constructor(private readonly files?: TemporaryWorkspaceFiles) {}
  private requireFiles(): TemporaryWorkspaceFiles {
    if (!this.files) throw new Error('Voice temporary workspace requires host spool files.');
    return this.files;
  }
  create(): string {
    return this.requireFiles().createPrivateTempDirectory('po-voice-');
  }
  writeFile(directory: string, fileName: string, data: Uint8Array): string {
    const files = this.requireFiles();
    const filePath = files.join(directory, fileName);
    files.writePrivateFile(filePath, data);
    return filePath;
  }
  remove(directory: string): void {
    this.requireFiles().removeDirectory(directory);
  }
}
function runProcess<A>(program: Effect.Effect<A, VoiceBoundaryFailure | VoiceProcessError>): Promise<A> {
  return Effect.runPromiseWith(Context.empty())(program).catch(rethrowVoiceCause);
}

// Signal the OS child, but settle its public completion only from child events.
// Interrupting the wait on abort could release a private workspace before close.
function observeProcess(
  child: HostExtendedRawProcess,
  signal: AbortSignal | undefined,
  result: (code: number) => ProcessResult,
) {
  const closed = Deferred.makeUnsafe<ProcessResult, VoiceBoundaryFailure>();
  const abort = () => {
    child.kill(KILL_SIGNAL);
  };
  const onError = (error: Error) => Deferred.doneUnsafe(closed, Effect.fail(voiceBoundaryFailure(error)));
  const onClose = (code: number | null) => Deferred.doneUnsafe(closed, Effect.succeed(result(code ?? 1)));
  child.once('error', onError);
  child.once('close', onClose);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return runProcess(
    Deferred.await(closed).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          signal?.removeEventListener('abort', abort);
          child.off('close', onClose);
          child.off('error', onError);
        }),
      ),
    ),
  );
}

function stopProcess<A>(process: RunningProcess, clock: IClock, completion: Promise<A>) {
  const grace = Effect.callback<void>((resume) => {
    const timer = clock.setTimeout(() => resume(Effect.void), STOP_GRACE_MS);
    return Effect.sync(() => clock.clear(timer));
  });
  const escalate = Effect.gen(function* () {
    yield* grace;
    process.signal(TERMINATE_SIGNAL);
    yield* grace;
    process.signal(KILL_SIGNAL);
  });
  return Effect.scoped(
    Effect.gen(function* () {
      process.signal(INTERRUPT_SIGNAL);
      yield* Effect.forkScoped(escalate, { startImmediately: true });
      return yield* Effect.tryPromise({ try: () => completion, catch: voiceBoundaryFailure });
    }),
  );
}

class FfmpegRecording implements RecordingHandle {
  constructor(
    readonly filePath: string,
    private readonly process: RunningProcess,
    private readonly clock: IClock,
    private readonly files: FfmpegRecorderFiles,
  ) {}
  stop(): Promise<void> {
    return runProcess(
      stopProcess(this.process, this.clock, this.process.completion).pipe(
        Effect.flatMap((result) =>
          result.code !== 0 && !this.files.exists(this.filePath)
            ? Effect.fail(new VoiceProcessError({ message: result.stderr || 'FFmpeg exited with code ' + result.code }))
            : Effect.void,
        ),
      ),
    );
  }
  abort(): Promise<void> {
    return runProcess(
      Effect.gen({ self: this }, function* () {
        this.process.signal(KILL_SIGNAL);
        yield* Effect.ignore(Effect.tryPromise({ try: () => this.process.completion, catch: voiceBoundaryFailure }));
      }),
    );
  }
}
export class FfmpegAudioRecorder implements IAudioRecorder {
  constructor(
    private readonly executables: IExecutableResolver,
    private readonly spawner: IProcessSpawner,
    private readonly clock: IClock,
    private readonly runtime?: { readonly platform?: string; readonly files?: FfmpegRecorderFiles },
  ) {}
  preflight(config: ResolvedVoiceConfig): void {
    if (this.runtime?.platform !== MACOS_PLATFORM) throw new Error(MACOS_RECORDING_ONLY_ERROR);
    this.executables.resolve(config.recorder.binary, FFMPEG_BINARY);
  }
  start(config: ResolvedVoiceConfig, workspace: string): RecordingHandle {
    if (!this.runtime?.files) throw new Error('FFmpeg audio recording requires host spool files.');
    const executable = this.executables.resolve(config.recorder.binary, FFMPEG_BINARY);
    const filePath = this.runtime.files.join(workspace, RECORDING_FILE);
    const args = [...FFMPEG_INPUT_OPTIONS, config.recorder.device, ...FFMPEG_PCM_OPTIONS, filePath];
    return new FfmpegRecording(filePath, this.spawner.start(executable, args), this.clock, this.runtime.files);
  }
}
class FfmpegPcmRecording implements LiveRecordingHandle {
  readonly completion: Promise<ProcessResult>;
  private readonly assembler = new PcmFrameAssembler();
  private readonly disposeStdout: () => void;
  private accepting = true;
  private stopping?: Promise<Uint8Array>;

  constructor(
    private readonly process: BinaryRunningProcess,
    private readonly clock: IClock,
    onFrame: (frame: Uint8Array) => void,
  ) {
    this.disposeStdout = process.onStdout((chunk) => {
      if (!this.accepting) return;
      for (const frame of this.assembler.push(chunk)) onFrame(frame);
    });
    this.completion = runProcess(
      Effect.tryPromise({ try: () => process.completion, catch: voiceBoundaryFailure }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            this.accepting = false;
            this.disposeStdout();
          }),
        ),
      ),
    );
  }

  stop(): Promise<Uint8Array> {
    this.stopping ??= runProcess(
      stopProcess(this.process, this.clock, this.completion).pipe(Effect.map(() => this.assembler.flush())),
    );
    return this.stopping;
  }

  abort(): Promise<Uint8Array> {
    return runProcess(
      Effect.gen({ self: this }, function* () {
        this.accepting = false;
        this.process.signal(KILL_SIGNAL);
        yield* Effect.ignore(Effect.tryPromise({ try: () => this.completion, catch: voiceBoundaryFailure }));
        return this.assembler.flush();
      }),
    );
  }
}
export class FfmpegPcmAudioRecorder implements IPcmAudioRecorder {
  constructor(
    private readonly executables: IExecutableResolver,
    private readonly spawner: IBinaryProcessSpawner,
    private readonly clock: IClock,
    private readonly platform?: string,
  ) {}
  preflight(config: ResolvedVoiceConfig): void {
    if (this.platform !== MACOS_PLATFORM) throw new Error(MACOS_RECORDING_ONLY_ERROR);
    this.executables.resolve(config.recorder.binary, FFMPEG_BINARY);
  }
  start(config: ResolvedVoiceConfig, onFrame: (frame: Uint8Array) => void): LiveRecordingHandle {
    const executable = this.executables.resolve(config.recorder.binary, FFMPEG_BINARY);
    const args = [...FFMPEG_INPUT_OPTIONS, config.recorder.device, ...FFMPEG_RAW_PCM_OPTIONS];
    return new FfmpegPcmRecording(this.spawner.start(executable, args), this.clock, onFrame);
  }
}
class MacOsSayPlayback implements TtsPlayback {
  readonly reference: TtsPlaybackReference;
  readonly completion: Promise<TtsPlaybackResult>;
  private requestedOutcome: TtsPlaybackOutcome | undefined;
  private stopping?: Promise<void>;
  private aborting?: Promise<void>;

  constructor(
    request: TtsSpeakRequest,
    private readonly process: BinaryRunningProcess,
    private readonly clock: IClock,
  ) {
    this.reference = {
      id: request.id,
      kind: request.kind,
      text: request.text,
      startedAt: clock.now(),
    };
    this.completion = runProcess(
      Effect.tryPromise({ try: () => process.completion, catch: voiceBoundaryFailure }).pipe(
        Effect.map((result): TtsPlaybackResult => ({
          outcome: this.requestedOutcome ?? (result.code === 0 ? 'completed' : 'failed'),
          reference: { ...this.reference, endedAt: this.clock.now() },
          process: result,
        })),
      ),
    );
  }

  stop(): Promise<void> {
    this.requestedOutcome ??= 'stopped';
    this.stopping ??= runProcess(Effect.asVoid(stopProcess(this.process, this.clock, this.completion)));
    return this.stopping;
  }

  abort(): Promise<void> {
    if (!this.aborting) {
      this.requestedOutcome = 'aborted';
      this.aborting = runProcess(
        Effect.gen({ self: this }, function* () {
          this.process.signal(KILL_SIGNAL);
          yield* Effect.tryPromise({ try: () => this.completion, catch: voiceBoundaryFailure });
        }),
      );
    }
    return this.aborting;
  }
}

export class MacOsSayTtsAdapter implements ITtsAdapter {
  constructor(
    private readonly executables: IExecutableResolver,
    private readonly spawner: IBinaryProcessSpawner,
    private readonly clock: IClock,
    private readonly platform?: string,
  ) {}

  preflight(_config: VoiceTtsConfig): void {
    if (this.platform !== MACOS_PLATFORM) throw new Error('Voice narration is supported on macOS only');
    this.executables.resolve(MACOS_SAY_BINARY, MACOS_SAY_FALLBACK);
  }
  speak(request: TtsSpeakRequest): TtsPlayback {
    const text = request.text.trim();
    if (!text) throw new Error('Voice narration text must not be empty');
    const args: string[] = [];
    if (request.config.voice) args.push('-v', request.config.voice);
    if (request.config.rate !== undefined) args.push('-r', String(request.config.rate));
    const executable = this.executables.resolve(MACOS_SAY_BINARY, MACOS_SAY_FALLBACK);
    const processHandle = this.spawner.start(executable, args, { stdin: 'pipe' });
    processHandle.writeStdin(text);
    processHandle.closeStdin();
    return new MacOsSayPlayback({ ...request, text }, processHandle, this.clock);
  }
}

export class MacOsSayPcmSynthesizer implements ClientNarrationSynthesizer {
  public constructor(
    private readonly executables: IExecutableResolver,
    private readonly spawner: IBinaryProcessSpawner,
    private readonly files?: MacOsSaySynthesizerFiles,
  ) {}

  public synthesize(request: TtsSpeakRequest, signal: AbortSignal): Promise<Uint8Array> {
    const { executables, spawner, files } = this;
    if (!files) return Promise.reject(new Error('Narration synthesis requires host spool files.'));
    return runProcess(
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* Effect.acquireRelease(
            Effect.sync(() => files.createPrivateTempDirectory('po-voice-narration-')),
            (directory) => Effect.sync(() => files.removeDirectory(directory)),
          );
          const filePath = files.join(directory, MACOS_SAY_AUDIO_FILE);
          const args = ['-o', filePath, '--file-format=WAVE', '--data-format=' + MACOS_SAY_PCM_FORMAT];
          if (request.config.voice) args.push('-v', request.config.voice);
          if (request.config.rate !== undefined) args.push('-r', String(request.config.rate));
          const executable = executables.resolve(MACOS_SAY_BINARY, MACOS_SAY_FALLBACK);
          const processHandle = spawner.start(executable, args, { signal, stdin: 'pipe' });
          const result = yield* Effect.try({
            try: () => {
              processHandle.writeStdin(request.text);
              processHandle.closeStdin();
            },
            catch: voiceBoundaryFailure,
          }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                processHandle.signal(KILL_SIGNAL);
                yield* Effect.ignore(
                  Effect.tryPromise({ try: () => processHandle.completion, catch: voiceBoundaryFailure }),
                );
              }),
            ),
            Effect.andThen(Effect.tryPromise({ try: () => processHandle.completion, catch: voiceBoundaryFailure })),
          );
          if (result.code !== 0)
            return yield* Effect.fail(
              new VoiceProcessError({ message: result.stderr || 'macOS say exited with code ' + result.code + '.' }),
            );
          files.chmodPrivateFile(filePath);
          return pcm16FromWav(files.readBytes(filePath));
        }),
      ),
    );
  }
}
function pcm16FromWav(buffer: Uint8Array): Uint8Array {
  const view = audioView(buffer);
  if (buffer.length < 12 || readFourCC(buffer, 0) !== 'RIFF' || readFourCC(buffer, 8) !== 'WAVE')
    throw new Error('Narration synthesis did not produce a PCM WAV file.');
  let offset = 12;
  let validFormat = false;
  let audio: Uint8Array | undefined;
  while (offset + 8 <= buffer.length) {
    const id = readFourCC(buffer, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (id === 'fmt ' && size >= 16) {
      validFormat =
        view.getUint16(start, true) === 1 &&
        view.getUint16(start + 2, true) === PCM_CHANNELS &&
        view.getUint32(start + 4, true) === Number(SAMPLE_RATE) &&
        view.getUint16(start + 14, true) === PCM_BITS_PER_SAMPLE;
    } else if (id === 'data') audio = buffer.subarray(start, Math.min(start + size, buffer.length));
    offset = start + size + (size % 2);
  }
  if (!validFormat || audio === undefined || audio.byteLength % 2 !== 0)
    throw new Error('Narration synthesis must produce PCM16 16 kHz mono audio.');
  return copyAudio(audio);
}

export function writePrivatePcm16Wav(
  filePath: string,
  pcm: Uint8Array,
  files?: Pick<HostSpoolFiles, 'writePrivateFile'>,
): void {
  if (!files) throw new Error('Writing private PCM WAV files requires host spool files.');
  files.writePrivateFile(filePath, encodePcm16Wav(pcm));
}
export function analyzePcmWav(buffer: Uint8Array): AudioAnalysis {
  const view = audioView(buffer);
  if (buffer.length < 12 || readFourCC(buffer, 0) !== 'RIFF' || readFourCC(buffer, 8) !== 'WAVE')
    throw new Error('Recording is not a PCM WAV file');
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let audio: Uint8Array = new Uint8Array(0);
  while (offset + 8 <= buffer.length) {
    const id = readFourCC(buffer, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (id === 'fmt ' && size >= 16) {
      if (view.getUint16(start, true) !== 1) throw new Error('Recording must use PCM encoding');
      channels = view.getUint16(start + 2, true);
      sampleRate = view.getUint32(start + 4, true);
      bitsPerSample = view.getUint16(start + 14, true);
    } else if (id === 'data') audio = buffer.subarray(start, Math.min(start + size, buffer.length));
    offset = start + size + (size % 2);
  }
  if (channels !== PCM_CHANNELS || bitsPerSample !== PCM_BITS_PER_SAMPLE || sampleRate <= 0)
    throw new Error('Recording must be 16-bit mono PCM');
  const samples = audioView(audio);
  const frameSamples = Math.floor((sampleRate * ANALYSIS_FRAME_MS) / 1_000);
  let voicedFrames = 0;
  for (let sample = 0; sample + frameSamples <= audio.length / 2; sample += frameSamples) {
    let squareSum = 0;
    for (let index = 0; index < frameSamples; index += 1) {
      const value = samples.getInt16((sample + index) * 2, true) / PCM_VALUE_LIMIT;
      squareSum += value * value;
    }
    const rms = Math.sqrt(squareSum / frameSamples);
    const dbfs = rms === 0 ? Number.NEGATIVE_INFINITY : DBFS_SCALE * Math.log10(rms);
    if (dbfs > VOICED_DBFS_THRESHOLD) voicedFrames += 1;
  }
  const voicedMilliseconds = voicedFrames * ANALYSIS_FRAME_MS;
  return { silent: audio.length === 0 || voicedMilliseconds < MINIMUM_VOICED_MS, voicedMilliseconds };
}
export class PcmWavAnalyzer implements IAudioAnalyzer {
  public constructor(private readonly files?: Pick<HostSpoolFiles, 'readBytes'>) {}
  analyze(filePath: string): AudioAnalysis {
    if (!this.files) throw new Error('PCM WAV analysis requires host spool files.');
    return analyzePcmWav(this.files.readBytes(filePath));
  }
}
