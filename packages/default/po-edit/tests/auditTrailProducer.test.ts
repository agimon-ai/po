import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath, { join } from 'node:path';

import { hashLine } from '@agimon-ai/po-hashline';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHeadlessEditTool, type CommittedEditReport } from '../src/services/editTool';

const hostCrypto = createNodePlatform().hostCrypto;
const host = { paths: hostPath, hostCrypto };
describe('po-edit audit trail producer', () => {
  let root: string;
  let filePath: string;
  let fs: NodeExecutionEnv;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'po-edit-audit-'));
    filePath = join(root, 'sample.txt');
    await writeFile(filePath, 'alpha\nbeta\n', 'utf8');
    fs = new NodeExecutionEnv({ cwd: root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reports a committed edit once with toolCallId and new revisionRef', async () => {
    const reports: CommittedEditReport[] = [];
    const tool = createHeadlessEditTool(fs, host, (report) => {
      reports.push(report);
    });
    const before = await readFile(filePath);
    const hash = computeFileTag(before, hostCrypto);
    const line1 = `1#${hashLine('alpha')}`;

    const result = await tool.execute(
      'call-edit-1',
      { path: 'sample.txt', hash, edits: [{ from: line1, to: line1, content: 'gamma' }] },
      undefined,
      undefined,
      { cwd: root, sessionId: 's1' } as never,
    );

    expect(result.isError).not.toBe(true);
    const after = await readFile(filePath);
    expect(after.toString('utf8')).toBe('gamma\nbeta\n');
    expect(reports).toEqual([
      {
        path: filePath,
        toolCallId: 'call-edit-1',
        revisionRef: computeFileTag(after, hostCrypto),
      },
    ]);
  });

  it('does not report a no-op edit', async () => {
    const onCommitted = vi.fn();
    const tool = createHeadlessEditTool(fs, host, onCommitted);
    const before = await readFile(filePath);
    const hash = computeFileTag(before, hostCrypto);
    const line1 = `1#${hashLine('alpha')}`;

    const result = await tool.execute(
      'call-noop',
      { path: 'sample.txt', hash, edits: [{ from: line1, to: line1, content: 'alpha' }] },
      undefined,
      undefined,
      { cwd: root, sessionId: 's1' } as never,
    );

    expect(result.isError).not.toBe(true);
    expect(onCommitted).not.toHaveBeenCalled();
  });

  it('does not report a stale or rejected edit', async () => {
    const onCommitted = vi.fn();
    const tool = createHeadlessEditTool(fs, host, onCommitted);
    const line1 = `1#${hashLine('alpha')}`;

    const result = await tool.execute(
      'call-stale',
      { path: 'sample.txt', hash: '00000000', edits: [{ from: line1, to: line1, content: 'gamma' }] },
      undefined,
      undefined,
      { cwd: root, sessionId: 's1' } as never,
    );

    expect(result.isError).toBe(true);
    expect(onCommitted).not.toHaveBeenCalled();
  });

  it('preserves a committed edit even when the audit callback throws', async () => {
    const onCommitted = vi.fn(async () => {
      throw new Error('audit store unavailable');
    });
    const tool = createHeadlessEditTool(fs, host, onCommitted);
    const before = await readFile(filePath);
    const hash = computeFileTag(before, hostCrypto);
    const line1 = `1#${hashLine('alpha')}`;

    const result = await tool.execute(
      'call-fail-audit',
      { path: 'sample.txt', hash, edits: [{ from: line1, to: line1, content: 'delta' }] },
      undefined,
      undefined,
      { cwd: root, sessionId: 's1' } as never,
    );

    expect(result.isError).not.toBe(true);
    expect(await readFile(filePath, 'utf8')).toBe('delta\nbeta\n');
    expect(onCommitted).toHaveBeenCalledTimes(1);
  });
});
