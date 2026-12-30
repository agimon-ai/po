import type { FileSystem } from '@agimon-ai/po-core/platform';
import * as pi from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import * as nodeHost from '../../../src/services/editHost';
import * as edgeHost from '../../../src/services/editHost/index.edge';

const lines = (count: number, change: readonly number[] = []): string =>
  Array.from({ length: count }, (_, index) =>
    change.includes(index + 1) ? `CHANGED ${index + 1}` : `line ${index + 1}`,
  )
    .join('\n')
    .concat('\n');

const PAIRS: readonly (readonly [string, string])[] = [
  ['same\n', 'same\n'],
  [lines(5), lines(5, [3])],
  ['a\nb\n', 'new\na\nb\n'],
  ['a\nb\nc\n', 'a\nb\n'],
  [lines(40), lines(40, [3, 38])],
  [lines(60), lines(60, [1, 30, 60])],
  ['a\nb', 'a\nb\n'],
  ['', 'x\n'],
  ['x\n', ''],
  ['one\ntwo\nthree\n', 'one\nTWO\nthree\nfour\n'],
];

const filesystem = (id: string): FileSystem => ({ id }) as unknown as FileSystem;

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('edit host on Node', () => {
  it('is Pi itself, so the Node tool keeps Pi behavior', () => {
    expect(nodeHost.generateDiffString).toBe(pi.generateDiffString);
    expect(nodeHost.generateUnifiedPatch).toBe(pi.generateUnifiedPatch);
  });

  it('runs the mutation and returns its result', async () => {
    await expect(nodeHost.withFileMutationQueue(filesystem('a'), '/tmp/edit-host-a.txt', async () => 7)).resolves.toBe(
      7,
    );
  });
});

describe('edit host on the edge', () => {
  it('generates the display diff exactly as Pi does', () => {
    for (const [before, after] of PAIRS) {
      expect(edgeHost.generateDiffString(before, after)).toEqual(pi.generateDiffString(before, after));
      expect(edgeHost.generateDiffString(before, after, 1)).toEqual(pi.generateDiffString(before, after, 1));
    }
  });

  it('generates the unified patch exactly as Pi does', () => {
    for (const [before, after] of PAIRS) {
      expect(edgeHost.generateUnifiedPatch('src/a.ts', before, after)).toBe(
        pi.generateUnifiedPatch('src/a.ts', before, after),
      );
      expect(edgeHost.generateUnifiedPatch('src/a.ts', before, after, 1)).toBe(
        pi.generateUnifiedPatch('src/a.ts', before, after, 1),
      );
    }
  });

  it('runs mutations of one file in call order, one at a time', async () => {
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const first = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/f.txt', async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      order.push('first:end');
      return 1;
    });
    const second = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/f.txt', async () => {
      order.push('second');
      return 2;
    });

    await settle();
    expect(order).toEqual(['first:start']);

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('does not make different files, or different file namespaces, wait for each other', async () => {
    let releaseFirst: () => void = () => undefined;
    const started: string[] = [];
    const first = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/f.txt', async () => {
      started.push('first');
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    });
    const otherFile = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/g.txt', async () => {
      started.push('other file');
    });
    const otherNamespace = edgeHost.withFileMutationQueue(filesystem('b'), '/workspace/f.txt', async () => {
      started.push('other namespace');
    });

    await Promise.all([otherFile, otherNamespace]);
    expect(started).toEqual(['first', 'other file', 'other namespace']);

    releaseFirst();
    await first;
  });

  it('keys a file by its resolved path', async () => {
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const first = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/src/../f.txt', async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      order.push('first:end');
    });
    const second = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/f.txt', async () => {
      order.push('second');
    });

    await settle();
    expect(order).toEqual(['first:start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('lets the next mutation run after one fails and passes the failure on', async () => {
    const failure = new Error('write refused');
    const first = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/f.txt', async () => {
      throw failure;
    });
    const second = edgeHost.withFileMutationQueue(filesystem('a'), '/workspace/f.txt', async () => 'ran');

    await expect(first).rejects.toBe(failure);
    await expect(second).resolves.toBe('ran');
  });
});
