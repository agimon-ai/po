import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { readFleetTranscriptTail } from '../../../src/services/fleetTranscript';
import { nodeDiscoveryIo } from '../../support/discoveryIo';

it('resumes at the last complete byte boundary when a transcript splits a UTF-8 character', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-transcript-'));
  try {
    const file = join(dir, 'transcript');
    const first = JSON.stringify({ recordType: 'stdout', text: 'hé' }) + '\n';
    const bytes = Buffer.from(first + JSON.stringify({ recordType: 'stderr', text: '🌍' }));
    const split = bytes.indexOf('🌍') + 1;
    await writeFile(file, bytes.subarray(0, split));
    const io = nodeDiscoveryIo();
    const tail = await readFleetTranscriptTail(io, file);
    expect(tail.byteOffset).toBe(Buffer.byteLength(first));
    await appendFile(file, bytes.subarray(split));
    const resumed = await readFleetTranscriptTail(io, file, tail);
    expect(resumed.byteOffset).toBe(bytes.length);
    expect(resumed.events.map((event) => event.text)).toEqual(['hé', '🌍']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
