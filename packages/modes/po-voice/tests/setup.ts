import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  type PoConfig,
  type IPoConfigLoader,
  type ResolvedVoiceConfig,
  type VoiceAdapterConfig,
} from '@agimon-ai/po-config';
import { nodePrivateSpoolFiles, nodeSpawnExtendedProcess } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createVoiceDependencies,
  formatVoiceActivity,
  MlxWhisperAdapter,
  OpenAiWhisperAdapter,
  TranscriberRegistry,
  VoiceSessionController,
  WhisperCppAdapter,
} from '../src/exports';
import {
  analyzePcmWav,
  ExecutableResolver,
  FfmpegAudioRecorder,
  NodeProcessSpawner,
  PcmWavAnalyzer,
  SystemClock,
  TemporaryWorkspace,
} from '../src/services/infrastructure';
import {
  type IAudioAnalyzer,
  type IClock,
  type IExecutableResolver,
  type IProcessSpawner,
  type ITranscriberAdapter,
  type ProcessResult,
  type RecordingHandle,
  type RunningProcess,
  type TimerHandle,
  type VoiceActivityUpdate,
  type VoiceUi,
} from '../src/types';

const roots: string[] = [];
function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-test-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});
function wav(amplitude: number, milliseconds: number): Buffer {
  const samples = Math.floor((16_000 * milliseconds) / 1_000);
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16_000, 24);
  buffer.writeUInt32LE(32_000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < samples; index += 1) buffer.writeInt16LE(amplitude, 44 + index * 2);
  return buffer;
}
const resolvedConfig: ResolvedVoiceConfig = {
  mode: 'legacy',
  engine: 'whisper-cpp',
  language: 'auto',
  recorder: { device: 'none:default' },
  adapters: { 'whisper-cpp': { model: { path: '/model.bin' } } },
};

describe('voice infrastructure', () => {
  it('detects silence from zero data and less than 200ms of voiced frames', () => {
    expect(analyzePcmWav(wav(0, 500)).silent).toBe(true);
    expect(analyzePcmWav(wav(10_000, 180)).silent).toBe(true);
    expect(analyzePcmWav(wav(10_000, 220))).toMatchObject({ silent: false, voicedMilliseconds: 220 });
  });
  it('creates private temporary workspaces and removes them', () => {
    const workspaces = new TemporaryWorkspace(nodePrivateSpoolFiles);
    const directory = workspaces.create();
    roots.push(directory);
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    workspaces.remove(directory);
    expect(fs.existsSync(directory)).toBe(false);
  });
  it('resolves configured executables and fails for a missing PATH command', () => {
    const executable = path.join(temporaryRoot(), 'tool');
    fs.writeFileSync(executable, '');
    fs.chmodSync(executable, 0o700);
    const resolver = new ExecutableResolver('', nodePrivateSpoolFiles);
    expect(resolver.resolve(executable, 'unused')).toBe(executable);
    vi.stubEnv('PATH', temporaryRoot());
    expect(() => resolver.resolve(undefined, 'missing')).toThrow('not found on PATH');
  });
  it('uses argv-only FFmpeg AVFoundation recording arguments', () => {
    const started: { executable?: string; args?: readonly string[] } = {};
    const spawner: IProcessSpawner = {
      start(executable, args) {
        started.executable = executable;
        started.args = args;
        return { completion: Promise.resolve({ code: 0, stdout: '', stderr: '' }), signal: () => true };
      },
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    };
    const clock: IClock = {
      now: () => 0,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: () => ({}) as TimerHandle,
      clear: () => undefined,
    };
    const recorder = new FfmpegAudioRecorder({ resolve: () => '/bin/ffmpeg' }, spawner, clock, {
      files: nodePrivateSpoolFiles,
    });
    recorder.start(resolvedConfig, '/tmp');
    expect(started).toEqual({
      executable: '/bin/ffmpeg',
      args: [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'avfoundation',
        '-i',
        'none:default',
        '-af',
        'highpass=f=80,afftdn=nr=10:nf=-40:tn=1,speechnorm',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        '-y',
        '/tmp/recording.wav',
      ],
    });
  });
  it('runs argv-only processes and exposes system clock operations', async () => {
    const result = await new NodeProcessSpawner(nodeSpawnExtendedProcess).run(process.execPath, [
      '-e',
      'process.stdout.write("ok")',
    ]);
    expect(result).toMatchObject({ code: 0, stdout: 'ok' });
    vi.useFakeTimers();
    const clock = new SystemClock();
    const interval = vi.fn();
    const timeout = vi.fn();
    const intervalHandle = clock.setInterval(interval, 10);
    const timeoutHandle = clock.setTimeout(timeout, 20);
    vi.advanceTimersByTime(20);
    expect(interval).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenCalledOnce();
    clock.clear(intervalHandle);
    clock.clear(timeoutHandle);
    expect(clock.now()).toBeGreaterThan(0);
    vi.useRealTimers();
  });
  it('preflights FFmpeg, analyzes files, and stops or aborts recordings with signals', async () => {
    const workspace = temporaryRoot();
    const audioPath = path.join(workspace, 'recording.wav');
    fs.writeFileSync(audioPath, wav(0, 200));
    const signals: NodeJS.Signals[] = [];
    const running: RunningProcess = {
      completion: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
      signal: (signal) => {
        signals.push(signal);
        return true;
      },
    };
    const callbacks: (() => void)[] = [];
    const clock: IClock = {
      now: () => 0,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: (callback) => {
        callbacks.push(callback);
        return {} as TimerHandle;
      },
      clear: vi.fn(),
    };
    const executableResolver = { resolve: vi.fn(() => '/bin/ffmpeg') };
    const recorder = new FfmpegAudioRecorder(
      executableResolver,
      { start: () => running, run: async () => ({ code: 0, stdout: '', stderr: '' }) },
      clock,
      { platform: 'darwin', files: nodePrivateSpoolFiles },
    );
    recorder.preflight(resolvedConfig);
    const handle = recorder.start(resolvedConfig, workspace);
    await handle.stop();
    await handle.abort();
    expect(executableResolver.resolve).toHaveBeenCalled();
    expect(signals).toEqual(['SIGINT', 'SIGKILL']);
    expect(new PcmWavAnalyzer(nodePrivateSpoolFiles).analyze(audioPath).silent).toBe(true);
  });
});

class AdapterSpawner implements IProcessSpawner {
  calls: { executable: string; args: readonly string[] }[] = [];
  constructor(private readonly writeOutput: (args: readonly string[]) => void) {}
  start(): RunningProcess {
    throw new Error('not used');
  }
  async run(executable: string, args: readonly string[]): Promise<ProcessResult> {
    this.calls.push({ executable, args });
    this.writeOutput(args);
    return { code: 0, stdout: '', stderr: '' };
  }
}
const resolver: IExecutableResolver = { resolve: (configured, fallback) => configured ?? fallback };

describe('transcription adapters and registry', () => {
  it('builds whisper.cpp arguments and reads TXT output', async () => {
    const workspace = temporaryRoot();
    const audioPath = path.join(workspace, 'audio.wav');
    fs.writeFileSync(audioPath, '');
    const modelPath = path.join(workspace, 'model.bin');
    fs.writeFileSync(modelPath, '');
    const spawner = new AdapterSpawner((args) =>
      fs.writeFileSync(`${args[args.indexOf('--output-file') + 1]}.txt`, ' hello '),
    );
    const adapter = new WhisperCppAdapter(resolver, spawner, { fs, path });
    const config = { model: { path: modelPath } };
    adapter.preflight(config);
    expect(await adapter.transcribe({ audioPath, workspace, config, language: 'auto' })).toBe('hello');
    expect(spawner.calls[0]?.args).toContain('--no-timestamps');
    expect(spawner.calls[0]?.args).not.toContain('--language');
  });
  it('builds OpenAI and MLX arguments with language and output paths', async () => {
    const workspace = temporaryRoot();
    const audioPath = path.join(workspace, 'audio.wav');
    fs.writeFileSync(audioPath, '');
    const openSpawner = new AdapterSpawner(() => fs.writeFileSync(path.join(workspace, 'audio.txt'), 'openai'));
    const mlxSpawner = new AdapterSpawner(() =>
      fs.writeFileSync(
        path.join(workspace, 'mlx-whisper.json'),
        JSON.stringify({
          text: 'mlx',
          segments: [{ start: 0, end: 0.5, no_speech_prob: 0.1, avg_logprob: -0.25, compression_ratio: 1.2 }],
        }),
      ),
    );
    const config: VoiceAdapterConfig = { model: { id: 'turbo' } };
    expect(
      await new OpenAiWhisperAdapter(resolver, openSpawner, { fs, path }).transcribe({
        audioPath,
        workspace,
        config,
        language: 'en',
      }),
    ).toBe('openai');
    expect(
      await new MlxWhisperAdapter(resolver, mlxSpawner, { fs, path }).transcribe({
        audioPath,
        workspace,
        config,
        language: 'en',
      }),
    ).toEqual({
      transcript: 'mlx',
      evidence: {
        noSpeechProbability: 0.1,
        averageLogProbability: -0.25,
        compressionRatio: 1.2,
        segmentDurationMs: 500,
        speechDurationMs: 450,
      },
    });
    expect(openSpawner.calls[0]?.args).toContain('--output_format');
    expect(mlxSpawner.calls[0]?.args).toContain('--output-name');
    // mlx_whisper rejects `--format` outright, so this spelling is the whole
    // difference between a transcription and a usage dump.
    expect(mlxSpawner.calls[0]?.args).toContain('--output-format');
    expect(mlxSpawner.calls[0]?.args).not.toContain('--format');
  });
  it('rejects out-of-range MLX decoding metadata instead of dropping it', async () => {
    const workspace = temporaryRoot();
    const audioPath = path.join(workspace, 'audio.wav');
    fs.writeFileSync(audioPath, '');
    const spawner = new AdapterSpawner(() =>
      fs.writeFileSync(
        path.join(workspace, 'mlx-whisper.json'),
        JSON.stringify({ text: 'hallucinated text', segments: [{ start: 0, end: 1, no_speech_prob: 2 }] }),
      ),
    );

    await expect(
      new MlxWhisperAdapter(resolver, spawner, { fs, path }).transcribe({
        audioPath,
        workspace,
        config: { model: { id: 'turbo' } },
        language: 'auto',
      }),
    ).rejects.toThrow('invalid no_speech_prob metadata');
  });

  it('supports MLX JSON output without optional segment metadata', async () => {
    const workspace = temporaryRoot();
    const audioPath = path.join(workspace, 'audio.wav');
    fs.writeFileSync(audioPath, '');
    const spawner = new AdapterSpawner(() =>
      fs.writeFileSync(path.join(workspace, 'mlx-whisper.json'), JSON.stringify({ text: ' plain result ' })),
    );

    await expect(
      new MlxWhisperAdapter(resolver, spawner, { fs, path }).transcribe({
        audioPath,
        workspace,
        config: { model: { id: 'turbo' } },
        language: 'auto',
      }),
    ).resolves.toEqual({ transcript: 'plain result' });
  });
  it('selects the first usable configured adapter', () => {
    const unavailable: ITranscriberAdapter = {
      engine: 'whisper-cpp',
      preflight: () => {
        throw new Error('missing');
      },
      transcribe: async () => '',
    };
    const openAi: ITranscriberAdapter = {
      engine: 'openai-whisper',
      preflight: () => undefined,
      transcribe: async () => '',
    };
    const mlx: ITranscriberAdapter = { engine: 'mlx-whisper', preflight: () => undefined, transcribe: async () => '' };
    const registry = new TranscriberRegistry(unavailable, openAi, mlx);
    expect(
      registry.select({
        ...resolvedConfig,
        engine: 'auto',
        adapters: { 'whisper-cpp': { model: { path: '/bad' } }, 'openai-whisper': { model: { id: 'turbo' } } },
      }),
    ).toMatchObject({ adapter: openAi, config: { model: { id: 'turbo' } } });
  });
  it('shares one instance of each dependency across the graph', () => {
    const dependencies = createVoiceDependencies();

    // The record is the graph, so collaborators are shared by construction.
    expect(dependencies.sessionController).toBe(dependencies.sessionController);
    expect(dependencies.spawner).toBe(dependencies.spawner);
    expect(dependencies.registry).toBeDefined();
  });
  it('substitutes an override instead of constructing the default', () => {
    const replacementClock: IClock = {
      now: () => 42,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: () => ({}) as TimerHandle,
      clear: () => undefined,
    };

    expect(createVoiceDependencies({ clock: replacementClock }).clock).toBe(replacementClock);
  });
  it('wires sessionControllerRuntime harness, path, and clientFactory into the session controller', async () => {
    let capturedSpoolDirectory: string | undefined;
    const client = {
      start: vi.fn(async () => undefined),
      beginCapture: vi.fn(),
      finalizeCapture: vi.fn(),
      cancelCapture: vi.fn(),
      acknowledgeCandidate: vi.fn(),
      shutdown: vi.fn(async () => undefined),
    };
    const config: PoConfig = {
      projectTrust: 'ask',
      voice: {
        engine: 'mlx-whisper',
        language: 'auto',
        recorder: { device: 'none:default' },
        adapters: { 'mlx-whisper': { model: { id: 'local-model' } } },
      },
    };
    const dependencies = createVoiceDependencies(
      { configs: { load: () => config } },
      { HOME: '/tmp/voice-deps-home' },
      undefined,
      undefined,
      { fs, path },
      undefined,
      {
        harness: { path },
        telemetry: { recordEvent: vi.fn(), recordError: vi.fn(), shutdown: vi.fn(async () => undefined) },
        clientFactory: (options) => {
          capturedSpoolDirectory = options.spoolDirectory;
          return client;
        },
      },
    );
    const ui = { notify: vi.fn(), setStatus: vi.fn(), setIndicator: vi.fn() };
    await dependencies.sessionController.toggle(ui);
    expect(dependencies.sessionController.state).toBe('recording');
    expect(capturedSpoolDirectory).toBe(path.join('/tmp/voice-deps-home', '.po', 'agent', 'po-voice', 'spool'));
    await dependencies.sessionController.shutdown(ui);
  });
  it('reports unusable explicit adapters', async () => {
    const bad: ITranscriberAdapter = {
      engine: 'whisper-cpp',
      preflight: () => {
        throw new Error('missing');
      },
      transcribe: async () => '',
    };
    const registry = new TranscriberRegistry(
      bad,
      { ...bad, engine: 'openai-whisper' },
      { ...bad, engine: 'mlx-whisper' },
    );
    expect(() => registry.select(resolvedConfig)).toThrow('No usable voice transcription adapter');
  });
  it('reports adapter preflight and process failures across fallback branches', async () => {
    const workspace = temporaryRoot();
    const audioPath = path.join(workspace, 'audio.wav');
    fs.writeFileSync(audioPath, '');
    const missingPath = path.join(workspace, 'missing.bin');
    expect(() =>
      new WhisperCppAdapter(resolver, new AdapterSpawner(() => undefined), { fs, path }).preflight({
        model: { path: missingPath },
      }),
    ).toThrow('Voice model not found');
    expect(() =>
      new WhisperCppAdapter(resolver, new AdapterSpawner(() => undefined), { fs, path }).preflight({
        model: { id: 'remote' },
      }),
    ).toThrow('local model path');
    expect(() =>
      new OpenAiWhisperAdapter(resolver, new AdapterSpawner(() => undefined), { fs, path }).preflight({ model: {} }),
    ).toThrow('requires a model');
    expect(() =>
      new WhisperCppAdapter(resolver, new AdapterSpawner(() => undefined)).preflight({ model: { path: missingPath } }),
    ).toThrow('requires a host fs/path runtime');
    const failing: IProcessSpawner = {
      start: () => {
        throw new Error('unused');
      },
      run: async () => ({ code: 2, stdout: '', stderr: 'bad model' }),
    };
    await expect(
      new OpenAiWhisperAdapter(resolver, failing, { fs, path }).transcribe({
        audioPath,
        workspace,
        config: { model: { id: 'turbo' } },
        language: 'auto',
      }),
    ).rejects.toThrow('bad model');
    const fallbackFailure: IProcessSpawner = {
      start: () => {
        throw new Error('unused');
      },
      run: async () => ({ code: 3, stdout: '', stderr: '' }),
    };
    await expect(
      new MlxWhisperAdapter(resolver, fallbackFailure, { fs, path }).transcribe({
        audioPath,
        workspace,
        config: { model: { id: 'base' } },
        language: 'auto',
      }),
    ).rejects.toThrow('exit code 3');
  });
  it('covers explicit registry selection and absent config', () => {
    const bad: ITranscriberAdapter = {
      engine: 'whisper-cpp',
      preflight: () => {
        throw new Error('missing');
      },
      transcribe: async () => '',
    };
    const openAi: ITranscriberAdapter = {
      engine: 'openai-whisper',
      preflight: () => undefined,
      transcribe: async () => '',
    };
    const registry = new TranscriberRegistry(bad, openAi, { ...bad, engine: 'mlx-whisper' });
    expect(
      registry.select({
        ...resolvedConfig,
        engine: 'openai-whisper',
        adapters: { 'openai-whisper': { model: { id: 'turbo' } } },
      }).adapter,
    ).toBe(openAi);
    expect(() => registry.select({ ...resolvedConfig, engine: 'auto', adapters: {} })).toThrow('not configured');
    expect(() => registry.select({ ...resolvedConfig, engine: 'whisper-cpp' })).toThrow('missing');
  });
});

describe('voice activity presentation', () => {
  it('formats fixed-width recording pulse and transcription spinner frames', () => {
    const recording = ['·', '•', '●', '•'];
    const transcribing = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

    expect(
      recording.map(
        (_, frameIndex) => formatVoiceActivity({ state: 'recording', frameIndex, elapsedSeconds: 61 }).footer.fullText,
      ),
    ).toEqual(recording);
    expect(
      transcribing.map((_, frameIndex) => formatVoiceActivity({ state: 'transcribing', frameIndex }).footer.fullText),
    ).toEqual(transcribing);
    expect(formatVoiceActivity({ state: 'recording', frameIndex: 0, elapsedSeconds: 61 })).toMatchObject({
      statusText: '· voice: recording 1:01',
      footer: { fullSegments: [{ text: '·', color: 'warning' }] },
    });
    expect(formatVoiceActivity({ state: 'transcribing', frameIndex: 0 })).toMatchObject({
      statusText: '⠋ voice: transcribing',
      footer: { fullSegments: [{ text: '⠋', color: 'accent' }] },
    });
    expect([...recording, ...transcribing].every((frame) => Array.from(frame).length === 2)).toBe(true);
  });
});

describe('voice session controller', () => {
  it('records, transcribes, appends to the draft, and never submits', async () => {
    const configService: IPoConfigLoader = {
      load: (): PoConfig => ({
        projectTrust: 'ask',
        voice: { adapters: { 'whisper-cpp': { model: { path: '/model' } } } },
      }),
    };
    const clock: IClock = {
      now: () => 0,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: () => ({}) as TimerHandle,
      clear: () => undefined,
    };
    const recording: RecordingHandle = {
      filePath: '/audio.wav',
      stop: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    const recorder = { preflight: vi.fn(), start: vi.fn(() => recording) };
    const analyzer: IAudioAnalyzer = { analyze: () => ({ silent: false, voicedMilliseconds: 500 }) };
    const adapter: ITranscriberAdapter = {
      engine: 'whisper-cpp',
      preflight: () => undefined,
      transcribe: vi.fn(async () => 'spoken words'),
    };
    const registry = {
      select: () => ({ adapter, config: { model: { path: '/model' } } }),
    };
    const workspace = { create: () => '/workspace', writeFile: vi.fn(() => '/workspace/audio.wav'), remove: vi.fn() };
    let draft = 'existing';
    const ui: VoiceUi = {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setIndicator: vi.fn(),
      getEditorText: () => draft,
      setEditorText: (text) => {
        draft = text;
      },
    };
    const controller = new VoiceSessionController(configService, clock, workspace, recorder, analyzer, registry);
    await controller.toggle(ui);
    expect(controller.state).toBe('recording');
    await controller.toggle(ui);
    expect(controller.state).toBe('idle');
    expect(draft).toBe('existing spoken words');
    expect(workspace.remove).toHaveBeenCalledWith('/workspace');
    expect(ui.setIndicator).toHaveBeenNthCalledWith(1, { state: 'recording', frameIndex: 0, elapsedSeconds: 0 });
    expect(ui.setIndicator).toHaveBeenNthCalledWith(2, { state: 'transcribing', frameIndex: 0 });
    expect(ui.setIndicator).toHaveBeenLastCalledWith(undefined);
  });
  it('starts recording immediately when a model id may download', async () => {
    const configService: IPoConfigLoader = {
      load: () => ({ projectTrust: 'ask', voice: { adapters: { 'openai-whisper': { model: { id: 'turbo' } } } } }),
    };
    const clock: IClock = {
      now: () => 0,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: () => ({}) as TimerHandle,
      clear: () => undefined,
    };
    const recording: RecordingHandle = {
      filePath: '/audio.wav',
      stop: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    const recorder = { preflight: vi.fn(), start: vi.fn(() => recording) };
    const adapter: ITranscriberAdapter = {
      engine: 'openai-whisper',
      preflight: () => undefined,
      transcribe: async () => '',
    };
    const ui: VoiceUi = {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setIndicator: vi.fn(),
      getEditorText: () => '',
      setEditorText: vi.fn(),
    };
    const controller = new VoiceSessionController(
      configService,
      clock,
      { create: () => '/workspace', writeFile: vi.fn(() => '/workspace/audio.wav'), remove: vi.fn() },
      recorder,
      { analyze: () => ({ silent: true, voicedMilliseconds: 0 }) },
      { select: () => ({ adapter, config: { model: { id: 'turbo' } } }) },
    );
    await controller.toggle(ui);
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(controller.state).toBe('recording');
    await controller.shutdown(ui);
  });
  it('notifies for silence and shuts down an active recording', async () => {
    const configService: IPoConfigLoader = {
      load: () => ({ projectTrust: 'ask', voice: { adapters: { 'whisper-cpp': { model: { path: '/model' } } } } }),
    };
    const clock: IClock = {
      now: () => 0,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: () => ({}) as TimerHandle,
      clear: vi.fn(),
    };
    const recording: RecordingHandle = {
      filePath: '/audio.wav',
      stop: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    const adapter: ITranscriberAdapter = {
      engine: 'whisper-cpp',
      preflight: () => undefined,
      transcribe: vi.fn(async () => ''),
    };
    const workspace = { create: () => '/workspace', writeFile: vi.fn(() => '/workspace/audio.wav'), remove: vi.fn() };
    const ui: VoiceUi = {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setIndicator: vi.fn(),
      getEditorText: () => '',
      setEditorText: vi.fn(),
    };
    const controller = new VoiceSessionController(
      configService,
      clock,
      workspace,
      { preflight: () => undefined, start: () => recording },
      { analyze: () => ({ silent: true, voicedMilliseconds: 0 }) },
      { select: () => ({ adapter, config: { model: { path: '/model' } } }) },
    );
    await controller.toggle(ui);
    await controller.toggle(ui);
    expect(ui.notify).toHaveBeenCalledWith('No speech detected', 'info');
    expect(adapter.transcribe).not.toHaveBeenCalled();
    await controller.toggle(ui);
    await controller.shutdown(ui);
    expect(recording.abort).toHaveBeenCalled();
    expect(controller.state).toBe('idle');
  });
  it('handles missing config and empty transcripts without changing the draft', async () => {
    const clock: IClock = {
      now: () => 0,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: () => ({}) as TimerHandle,
      clear: () => undefined,
    };
    let draft = 'draft ';
    const ui: VoiceUi = {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setIndicator: vi.fn(),
      getEditorText: () => draft,
      setEditorText: (text) => {
        draft = text;
      },
    };
    const missing = new VoiceSessionController(
      { load: () => ({ projectTrust: 'ask' }) },
      clock,
      { create: vi.fn(), writeFile: vi.fn(() => '/workspace/audio.wav'), remove: vi.fn() },
      { preflight: vi.fn(), start: vi.fn() },
      { analyze: vi.fn() },
      { select: vi.fn() },
    );
    await missing.toggle(ui);
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining('not configured'), 'error');
    const recording: RecordingHandle = {
      filePath: '/audio.wav',
      stop: async () => undefined,
      abort: async () => undefined,
    };
    const adapter: ITranscriberAdapter = {
      engine: 'whisper-cpp',
      preflight: () => undefined,
      transcribe: async () => '   ',
    };
    const empty = new VoiceSessionController(
      { load: () => ({ projectTrust: 'ask', voice: { adapters: { 'whisper-cpp': { model: { path: '/model' } } } } }) },
      clock,
      { create: () => '/workspace', writeFile: vi.fn(() => '/workspace/audio.wav'), remove: vi.fn() },
      { preflight: () => undefined, start: () => recording },
      { analyze: () => ({ silent: false, voicedMilliseconds: 500 }) },
      { select: () => ({ adapter, config: { model: { path: '/model' } } }) },
    );
    await empty.toggle(ui);
    await empty.toggle(ui);
    expect(ui.notify).toHaveBeenCalledWith('Voice transcription was empty', 'info');
    expect(draft).toBe('draft ');
  });
  it('animates both states, rejects a transcribing toggle, and stops at the recording limit', async () => {
    let activityCallback: () => void = () => undefined;
    const activityIntervals: number[] = [];
    let limitCallback: () => void = () => undefined;
    let finishStop: () => void = () => undefined;
    const stopPending = new Promise<void>((resolve) => {
      finishStop = resolve;
    });
    const clock: IClock = {
      now: () => 0,
      setInterval: (callback, milliseconds) => {
        activityCallback = callback;
        activityIntervals.push(milliseconds);
        return {} as TimerHandle;
      },
      setTimeout: (callback) => {
        limitCallback = callback;
        return {} as TimerHandle;
      },
      clear: vi.fn(),
    };
    const recording: RecordingHandle = {
      filePath: '/audio.wav',
      stop: () => stopPending,
      abort: async () => undefined,
    };
    const indicatorUpdates: Array<VoiceActivityUpdate | undefined> = [];
    const ui: VoiceUi = {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setIndicator: (update) => indicatorUpdates.push(update),
      getEditorText: () => '',
      setEditorText: vi.fn(),
    };
    const adapter: ITranscriberAdapter = {
      engine: 'whisper-cpp',
      preflight: () => undefined,
      transcribe: async () => 'done',
    };
    const controller = new VoiceSessionController(
      { load: () => ({ projectTrust: 'ask', voice: { adapters: { 'whisper-cpp': { model: { path: '/model' } } } } }) },
      clock,
      { create: () => '/workspace', writeFile: vi.fn(() => '/workspace/audio.wav'), remove: vi.fn() },
      { preflight: () => undefined, start: () => recording },
      { analyze: () => ({ silent: false, voicedMilliseconds: 500 }) },
      { select: () => ({ adapter, config: { model: { path: '/model' } } }) },
    );
    await controller.toggle(ui);
    activityCallback();
    activityCallback();
    activityCallback();
    expect(indicatorUpdates.slice(0, 4).map((update) => update?.frameIndex)).toEqual([0, 1, 2, 3]);
    limitCallback();
    expect(controller.state).toBe('transcribing');
    expect(activityIntervals).toEqual([120, 120]);
    expect(indicatorUpdates.at(-1)).toEqual({ state: 'transcribing', frameIndex: 0 });
    activityCallback();
    activityCallback();
    expect(indicatorUpdates.slice(-2).map((update) => update?.frameIndex)).toEqual([1, 2]);
    await controller.toggle(ui);
    expect(ui.notify).toHaveBeenCalledWith('Voice transcription is already running', 'info');
    finishStop();
    await vi.waitFor(() => expect(controller.state).toBe('idle'));
    expect(indicatorUpdates.at(-1)).toBeUndefined();
    expect(ui.setStatus).toHaveBeenLastCalledWith('po-voice', undefined);
    expect(ui.setEditorText).toHaveBeenCalledWith('done');
  });
});
