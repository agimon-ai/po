import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { readPiImageSettings } from '@agimon-ai/po-config/piConfig';
import { formatDimensionNote, resizeImage } from '@agimon-ai/po-core/images';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import * as pi from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as nodeHost from '../../../src/services/readHost';
import * as edgeHost from '../../../src/services/readHost/index.edge';

const paths = createNodePlatform().path;
let home = '';
let previousHome: string | undefined;
let previousAgentDirectory: string | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'po-read-host-home-'));
  previousHome = process.env.HOME;
  previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = home;
  delete process.env.PI_CODING_AGENT_DIR;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousAgentDirectory !== undefined) process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
  await rm(home, { recursive: true, force: true });
});

function writeSettings(value: unknown): void {
  const filePath = join(home, '.po', 'agent', 'settings.json');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value));
}

const lines = (count: number): string => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');
const SAMPLES = [
  '',
  'one',
  'one\ntwo\n',
  lines(2500),
  `${'y'.repeat(99)}\n`.repeat(1000),
  'z'.repeat(pi.DEFAULT_MAX_BYTES + 1),
  'éé\nab\ncd',
];
const OPTIONS = [undefined, { maxLines: 3 }, { maxBytes: 10 }, { maxLines: 1, maxBytes: 1 }];

describe('read host on Node', () => {
  it('shares portable hashline truncation helpers and keeps Pi image resizing', () => {
    expect(nodeHost.truncateHead).toBe(edgeHost.truncateHead);
    expect(nodeHost.truncateLine).toBe(edgeHost.truncateLine);
    expect(nodeHost.formatSize).toBe(edgeHost.formatSize);
    expect(nodeHost.DEFAULT_MAX_BYTES).toBe(pi.DEFAULT_MAX_BYTES);
    expect(nodeHost.resizeOperations.resize).toBe(pi.resizeImage);
  });

  it('reads image limits from Pi settings through the injected filesystem', async () => {
    writeSettings({ images: { autoResize: false, maxDimension: 300 } });
    const filesystem = new NodeExecutionEnv({ cwd: home });
    const spy = vi.spyOn(filesystem, 'readTextFile');
    await expect(nodeHost.readImageLimits(filesystem, BACKGROUND_CONTEXT, paths, home)).resolves.toEqual(
      await readPiImageSettings(filesystem, BACKGROUND_CONTEXT, home, paths),
    );
    expect(spy).toHaveBeenCalled();
  });
});

describe('read host on the edge', () => {
  it('truncates exactly as Pi does', () => {
    expect(edgeHost.DEFAULT_MAX_BYTES).toBe(pi.DEFAULT_MAX_BYTES);
    for (const sample of SAMPLES) {
      for (const options of OPTIONS) {
        expect(edgeHost.truncateHead(sample, options)).toEqual(pi.truncateHead(sample, options));
      }
    }
    for (const line of ['', 'short', 'x'.repeat(500), 'x'.repeat(501)]) {
      expect(edgeHost.truncateLine(line)).toEqual(pi.truncateLine(line));
    }
    for (const bytes of [0, 1023, 1024, 1536, 1024 * 1024, 7.25 * 1024 * 1024]) {
      expect(edgeHost.formatSize(bytes)).toBe(pi.formatSize(bytes));
    }
  });

  it('uses the core image host seam, whose Node and edge implementations are tested in core', () => {
    expect(edgeHost.resizeOperations.resize).toBe(resizeImage);
    expect(edgeHost.resizeOperations.formatDimensionNote).toBe(formatDimensionNote);
  });

  it('reads image limits through the filesystem it is given', async () => {
    const filesystem = new NodeExecutionEnv({ cwd: home });
    await expect(edgeHost.readImageLimits(filesystem, BACKGROUND_CONTEXT, paths, home)).resolves.toEqual({
      autoResize: true,
      maxDimension: 2000,
    });

    writeSettings({ images: { autoResize: false, maxDimension: 300 } });
    await expect(edgeHost.readImageLimits(filesystem, BACKGROUND_CONTEXT, paths, home)).resolves.toEqual({
      autoResize: false,
      maxDimension: 300,
    });
  });
});
