import { Buffer } from 'node:buffer';

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('../src/services/voiceBytes/sync');
  vi.resetModules();
});

it.each(['Node', 'Edge'])('copies and joins audio using %s allocation', async (host) => {
  if (host === 'Edge') {
    vi.doMock('../src/services/voiceBytes/sync', () => import('../src/services/voiceBytes/sync.edge'));
  }
  const { copyAudio, joinAudio } = await import('../src/services/voiceBytes');
  const { decodeAudioBase64 } = await import('../src/services/voiceBytes/sync');
  const source = Uint8Array.of(9, 1, 2, 9).subarray(1, 3);
  const copy = copyAudio(source);
  const joined = joinAudio([source, new Uint8Array(), Uint8Array.of(3)]);
  const decoded = decodeAudioBase64('AQID');
  source.fill(0);
  expect(copy).toBeInstanceOf(Uint8Array);
  expect(joined).toBeInstanceOf(Uint8Array);
  expect(Buffer.isBuffer(copy)).toBe(false);
  expect(Buffer.isBuffer(joined)).toBe(false);
  expect(Buffer.isBuffer(decoded)).toBe(false);
  expect([...copy]).toEqual([1, 2]);
  expect([...joined]).toEqual([1, 2, 3]);
  expect([...decoded]).toEqual([1, 2, 3]);
  expect([...joinAudio([copy], 3)]).toEqual([1, 2, 0]);
  expect(joinAudio([])).toHaveLength(0);

  const { encodePcm16Wav } = await import('../src/services/pcm');
  const { normalizePcm16 } = await import('../src/services/transcriptionCoordinator');
  const pcm = Uint8Array.of(99, 0, 128, 1, 0, 99).subarray(1, -1);
  const normalized = normalizePcm16(pcm);
  const wav = encodePcm16Wav(normalized);
  pcm.fill(0);
  expect([...normalized]).toEqual([0, 128, 1, 0]);
  normalized.fill(0);
  expect([...wav.subarray(40)]).toEqual([4, 0, 0, 0, 0, 128, 1, 0]);
});

it.each(['Node', 'Edge'])('decodeAudioBase64 matches Buffer.from(..., base64) on %s', async (host) => {
  if (host === 'Edge') {
    vi.doMock('../src/services/voiceBytes/sync', () => import('../src/services/voiceBytes/sync.edge'));
  }
  const { decodeAudioBase64 } = await import('../src/services/voiceBytes/sync');
  const cases = [
    '',
    'AQID',
    'AQI',
    'AQ',
    'A',
    'AQ==',
    'AQ=',
    'AQI=',
    'AQI==',
    'AQ ID',
    'AQ\nID',
    'AQ\r\nID',
    'AQ\tID',
    'AQ\fID',
    'AQ\vID',
    '  AQID  ',
    '!!!',
    'AQ!ID',
    'AQID=extra',
    'AQ==AQID',
    'AQ=ID',
    'AQI=ID',
    'AB=CD',
    'AB==CD',
    'A=BC',
    '=',
    '==',
    '===',
    '====',
    'A=',
    'A==',
    'AQID===',
    'ABCD=',
    'AQ-_',
    'AQ+/',
    'AB',
    'AB==',
    'AC',
    'AD',
    'AF',
    'A/',
    'A_',
    'AAB',
    'AAC',
    'a',
    'ab',
    'abc',
    'abcd',
    'abcde',
    'AQ\u0000ID',
    'AQ\u00a0ID',
    'AQéID',
    'AQ😀ID',
    '\u0141\u0151\u0149\u0144',
    'AQ\u013dID',
  ];
  for (const input of cases) {
    const expected = Buffer.from(input, 'base64');
    const actual = decodeAudioBase64(input);
    expect(actual, JSON.stringify(input)).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(actual), JSON.stringify(input)).toBe(false);
    expect([...actual], JSON.stringify(input)).toEqual([...expected]);
  }
});
