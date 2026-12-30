import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';

import { ManualTranscriptionError } from '../../dataTypes/ManualTranscriptionError';
import type { IExecutableResolver, IProcessSpawner } from '../../types';
import {
  MANUAL_TRANSCRIPTION_DECODE_TIMEOUT_MS,
  MANUAL_TRANSCRIPTION_MAX_DURATION_MS,
  type IEncodedAudioDecoder,
  type ManualTranscriptionMediaType,
} from '../../types/manualTranscription';
import { audioView, readFourCC } from '../voiceBytes';

const FFMPEG_BINARY = 'ffmpeg';
const INPUT_FILE_NAMES: Record<ManualTranscriptionMediaType, string> = {
  'audio/webm': 'recording.webm',
  'audio/mp4': 'recording.mp4',
  // Distinct from the decoder's output so FFmpeg never reads and writes one file.
  'audio/wav': 'recording-input.wav',
};
const OUTPUT_FILE_NAME = 'recording.wav';
const PCM_BYTES_PER_SECOND = 16_000 * 2;
const WEBM_SIGNATURE = [0x1a, 0x45, 0xdf, 0xa3];
const WAV_FORMAT_PCM = 1;
const WAV_FORMAT_IEEE_FLOAT = 3;
const WAV_FORMAT_EXTENSIBLE = 0xfffe;
// KSDATAFORMAT_SUBTYPE_* GUIDs share this tail after their 16-bit format tag.
const WAV_SUBFORMAT_GUID_TAIL = [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
const WAV_EXTENSIBLE_CB_SIZE = 22;
const WAV_MIN_SAMPLE_RATE = 8_000;
const WAV_MAX_SAMPLE_RATE = 48_000;
const WAV_MAX_CHANNELS = 2;
const WAV_PCM_BITS = [16, 24, 32];
const WAV_FLOAT_BITS = 32;

interface WavLayout {
  format: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataBytes: number;
}

function invalidAudio(message: string): ManualTranscriptionError {
  return new ManualTranscriptionError({ kind: 'invalid_audio', message });
}

/** Walks RIFF chunks within the declared RIFF size, rejecting truncation, duplicates, and data before format. */
function readWavLayout(wav: Uint8Array): WavLayout {
  if (wav.length < 12 || readFourCC(wav, 0) !== 'RIFF' || readFourCC(wav, 8) !== 'WAVE')
    throw invalidAudio('Audio is not a RIFF/WAVE file.');
  const view = audioView(wav);
  const end = view.getUint32(4, true) + 8;
  if (end > wav.length) throw invalidAudio('WAV file is truncated.');
  let offset = 12;
  let format: Omit<WavLayout, 'dataBytes'> | undefined;
  let dataBytes: number | undefined;
  while (offset + 8 <= end) {
    const chunk = readFourCC(wav, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > end) throw invalidAudio('WAV chunk is truncated.');
    if (chunk === 'fmt ') {
      if (format !== undefined || size < 16) throw invalidAudio('WAV format chunk is invalid.');
      let tag = view.getUint16(start, true);
      if (tag === WAV_FORMAT_EXTENSIBLE) {
        const cbSize = size < 40 ? 0 : view.getUint16(start + 16, true);
        if (
          cbSize < WAV_EXTENSIBLE_CB_SIZE ||
          size < 18 + cbSize ||
          view.getUint16(start + 18, true) !== view.getUint16(start + 14, true) ||
          !WAV_SUBFORMAT_GUID_TAIL.every((byte, index) => wav[start + 26 + index] === byte)
        )
          throw invalidAudio('WAV format chunk is invalid.');
        tag = view.getUint16(start + 24, true);
      }
      format = {
        format: tag,
        channels: view.getUint16(start + 2, true),
        sampleRate: view.getUint32(start + 4, true),
        byteRate: view.getUint32(start + 8, true),
        blockAlign: view.getUint16(start + 12, true),
        bitsPerSample: view.getUint16(start + 14, true),
      };
    } else if (chunk === 'data') {
      if (format === undefined || dataBytes !== undefined) throw invalidAudio('WAV data chunk is out of order.');
      dataBytes = size;
    }
    offset = start + size + (size % 2);
  }
  // A short trailing header or a missing pad byte leaves the walk off the RIFF end.
  if (offset !== end) throw invalidAudio('WAV chunk is truncated.');
  if (format === undefined || dataBytes === undefined) throw invalidAudio('WAV file has no audio data.');
  return { ...format, dataBytes };
}

function validateWav(audio: Uint8Array): void {
  const wav = readWavLayout(audio);
  const encoding =
    (wav.format === WAV_FORMAT_PCM && WAV_PCM_BITS.includes(wav.bitsPerSample)) ||
    (wav.format === WAV_FORMAT_IEEE_FLOAT && wav.bitsPerSample === WAV_FLOAT_BITS);
  const blockAlign = (wav.channels * wav.bitsPerSample) / 8;
  if (
    !encoding ||
    wav.channels < 1 ||
    wav.channels > WAV_MAX_CHANNELS ||
    wav.sampleRate < WAV_MIN_SAMPLE_RATE ||
    wav.sampleRate > WAV_MAX_SAMPLE_RATE ||
    wav.blockAlign !== blockAlign ||
    wav.byteRate !== wav.sampleRate * blockAlign ||
    wav.dataBytes % blockAlign !== 0
  )
    throw invalidAudio('WAV audio must be uncompressed mono or stereo PCM.');
  if ((wav.dataBytes / wav.byteRate) * 1_000 > MANUAL_TRANSCRIPTION_MAX_DURATION_MS)
    throw invalidAudio('Audio duration exceeds 300 seconds.');
}

function validateContainer(audio: Uint8Array, mediaType: ManualTranscriptionMediaType): void {
  if (mediaType === 'audio/wav') return validateWav(audio);
  const webm = audio.length >= 4 && WEBM_SIGNATURE.every((byte, index) => audio[index] === byte);
  const mp4 = audio.length >= 12 && readFourCC(audio, 4) === 'ftyp';
  if ((mediaType === 'audio/webm' && !webm) || (mediaType === 'audio/mp4' && !mp4))
    throw invalidAudio('Audio container does not match its media type.');
}

function pcmDataBytes(wav: Uint8Array): number {
  const layout = readWavLayout(wav);
  if (
    layout.format !== WAV_FORMAT_PCM ||
    layout.channels !== 1 ||
    layout.sampleRate !== 16_000 ||
    layout.byteRate !== PCM_BYTES_PER_SECOND ||
    layout.blockAlign !== 2 ||
    layout.bitsPerSample !== 16
  )
    throw invalidAudio('FFmpeg did not produce mono 16 kHz PCM16 audio.');
  return layout.dataBytes;
}

export class FfmpegEncodedAudioDecoder implements IEncodedAudioDecoder {
  public constructor(
    private readonly executables: IExecutableResolver,
    private readonly spawner: IProcessSpawner,
    private readonly fileSystem: FileSystem,
  ) {}

  public async decode(
    audio: Uint8Array,
    mediaType: ManualTranscriptionMediaType,
    workspace: string,
    configuredBinary?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    validateContainer(audio, mediaType);
    const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
    const inputPath = getOrThrow(await this.fileSystem.joinPath([workspace, INPUT_FILE_NAMES[mediaType]], context));
    const outputPath = getOrThrow(await this.fileSystem.joinPath([workspace, OUTPUT_FILE_NAME], context));
    if (!this.fileSystem.writeFileWithOptions || !this.fileSystem.setMode)
      throw new Error('Voice transcription filesystem does not support private file permissions.');
    getOrThrow(await this.fileSystem.writeFileWithOptions(inputPath, audio, { mode: 0o600 }, context));
    const controller = new AbortController();
    let timedOut = false;
    const abort = (): void => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, MANUAL_TRANSCRIPTION_DECODE_TIMEOUT_MS);
    try {
      let executable: string;
      try {
        executable = this.executables.resolve(configuredBinary, FFMPEG_BINARY);
      } catch (error) {
        throw new ManualTranscriptionError({
          kind: 'unavailable',
          message: error instanceof Error ? error.message : 'FFmpeg is unavailable.',
        });
      }
      const result = await this.spawner.run(
        executable,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-i',
          inputPath,
          '-t',
          String(MANUAL_TRANSCRIPTION_MAX_DURATION_MS / 1_000 + 0.001),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'pcm_s16le',
          '-f',
          'wav',
          '-y',
          outputPath,
        ],
        { signal: controller.signal },
      );
      if (timedOut) throw new ManualTranscriptionError({ kind: 'timeout', message: 'Audio decoding timed out.' });
      if (signal?.aborted) throw new Error('Voice transcription was cancelled.');
      if (result.code !== 0)
        throw new ManualTranscriptionError({
          kind: 'invalid_audio',
          message: 'FFmpeg could not decode the audio recording.',
        });
      getOrThrow(await this.fileSystem.setMode(outputPath, 0o600, context));
      const decodedBytes = pcmDataBytes(getOrThrow(await this.fileSystem.readBinaryFile(outputPath, context)));
      if (decodedBytes > (MANUAL_TRANSCRIPTION_MAX_DURATION_MS / 1_000) * PCM_BYTES_PER_SECOND)
        throw new ManualTranscriptionError({ kind: 'invalid_audio', message: 'Audio duration exceeds 300 seconds.' });
      return outputPath;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }
}
