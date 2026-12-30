import { audioView, copyAudio, joinAudio } from '../voiceBytes';
import { allocateAudio } from '../voiceBytes/sync';
export const PCM_SAMPLE_RATE = 16_000;
export const PCM_CHANNELS = 1;
export const PCM_BITS_PER_SAMPLE = 16;
export const PCM_FRAME_MS = 20;
export const PCM_BYTES_PER_SAMPLE = PCM_BITS_PER_SAMPLE / 8;
export const PCM_FRAME_BYTES = (PCM_SAMPLE_RATE * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE * PCM_FRAME_MS) / 1_000;

const WAV_HEADER_BYTES = 44;
const WAV_RIFF_CHUNK = 'RIFF';
const WAV_FORMAT = 'WAVE';
const WAV_FORMAT_CHUNK = 'fmt ';
const WAV_DATA_CHUNK = 'data';
const PCM_FORMAT = 1;

export class PcmFrameAssembler {
  private pending: Uint8Array = allocateAudio(0);

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.length === 0) return [];
    const combined = this.pending.length === 0 ? chunk : joinAudio([this.pending, chunk]);
    const completeBytes = combined.length - (combined.length % PCM_FRAME_BYTES);
    const frames: Uint8Array[] = [];
    for (let offset = 0; offset < completeBytes; offset += PCM_FRAME_BYTES) {
      frames.push(copyAudio(combined.subarray(offset, offset + PCM_FRAME_BYTES)));
    }
    this.pending = copyAudio(combined.subarray(completeBytes));
    return frames;
  }

  flush(): Uint8Array {
    const remainder = this.pending;
    this.pending = allocateAudio(0);
    return remainder;
  }
}

export function encodePcm16Wav(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  if (pcm.length % PCM_BYTES_PER_SAMPLE !== 0) throw new Error('PCM input must contain complete 16-bit samples');
  const byteRate = PCM_SAMPLE_RATE * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE;
  const blockAlign = PCM_CHANNELS * PCM_BYTES_PER_SAMPLE;
  const wav = allocateAudio(WAV_HEADER_BYTES + pcm.length);
  const view = audioView(wav);
  const encoder = new TextEncoder();
  wav.set(encoder.encode(WAV_RIFF_CHUNK), 0);
  view.setUint32(4, WAV_HEADER_BYTES - 8 + pcm.length, true);
  wav.set(encoder.encode(WAV_FORMAT), 8);
  wav.set(encoder.encode(WAV_FORMAT_CHUNK), 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, PCM_FORMAT, true);
  view.setUint16(22, PCM_CHANNELS, true);
  view.setUint32(24, PCM_SAMPLE_RATE, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, PCM_BITS_PER_SAMPLE, true);
  wav.set(encoder.encode(WAV_DATA_CHUNK), 36);
  view.setUint32(40, pcm.length, true);
  wav.set(pcm, WAV_HEADER_BYTES);
  return wav;
}
