import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath, { join } from 'node:path';

import { hashLine } from '@agimon-ai/po-hashline';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { generateDiffString, generateUnifiedPatch } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeHashlineEdit } from '../../../src/services/editTool';

// The shared edit tool, run with the edge form of its host seam.
vi.mock('../../../src/services/editHost', async () => await import('../../../src/services/editHost/index.edge'));

const hostCrypto = createNodePlatform().hostCrypto;
const host = { paths: hostPath, hostCrypto };
let directory = '';

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-edit-edge-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const anchor = (line: number, content: string): string => `${line}#${hashLine(content)}`;

describe('edit tool with the edge host', () => {
  it('applies an edit and reports the same diff and patch Pi would', async () => {
    const before = 'one\ntwo\nthree\n';
    const after = 'one\nTWO\nthree\n';
    await writeFile(join(directory, 'sample.txt'), before);

    const result = await executeHashlineEdit(
      {
        path: 'sample.txt',
        hash: computeFileTag(Buffer.from(before), hostCrypto),
        edits: [{ from: anchor(2, 'two'), to: anchor(2, 'two'), content: 'TWO' }],
      },
      directory,
      undefined,
      new NodeExecutionEnv({ cwd: directory }),
      host,
    );

    expect(await readFile(join(directory, 'sample.txt'), 'utf8')).toBe(after);
    expect(result.content[0].text).toBe(
      [
        'Edited sample.txt (1 range).',
        `@file sample.txt#${computeFileTag(Buffer.from(after), hostCrypto)}`,
        '[lines 1-3, was 1-3]',
        anchor(1, 'one') + '|one',
        anchor(2, 'TWO') + '|TWO',
        anchor(3, 'three') + '|three',
        '[Earlier anchors outside the edited ranges are still valid.]',
      ].join('\n'),
    );
    expect(result.details).toEqual({
      diff: generateDiffString(before, after).diff,
      patch: generateUnifiedPatch('sample.txt', before, after),
      firstChangedLine: 2,
    });
  });

  it('serializes two edits of one file made from the same snapshot', async () => {
    const before = 'one\ntwo\nthree\n';
    await writeFile(join(directory, 'sample.txt'), before);
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const edit = (content: string) =>
      executeHashlineEdit(
        {
          path: 'sample.txt',
          hash: computeFileTag(Buffer.from(before), hostCrypto),
          edits: [{ from: anchor(2, 'two'), to: anchor(2, 'two'), content }],
        },
        directory,
        undefined,
        filesystem,
        host,
      );

    const outcomes = await Promise.allSettled([edit('first'), edit('second')]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);
    expect((outcomes[1] as PromiseRejectedResult).reason).toMatchObject({
      message: expect.stringContaining('Stale file hash'),
    });
    expect(await readFile(join(directory, 'sample.txt'), 'utf8')).toBe('one\nfirst\nthree\n');
  });

  it('edits different files at the same time', async () => {
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    await writeFile(join(directory, 'a.txt'), 'a\n');
    await writeFile(join(directory, 'b.txt'), 'b\n');
    const edit = (path: string, line: string) =>
      executeHashlineEdit(
        {
          path,
          hash: computeFileTag(Buffer.from(`${line}\n`), hostCrypto),
          edits: [{ from: anchor(1, line), to: anchor(1, line), content: line.toUpperCase() }],
        },
        directory,
        undefined,
        filesystem,
        host,
      );

    await Promise.all([edit('a.txt', 'a'), edit('b.txt', 'b')]);

    expect(await readFile(join(directory, 'a.txt'), 'utf8')).toBe('A\n');
    expect(await readFile(join(directory, 'b.txt'), 'utf8')).toBe('B\n');
  });
});
