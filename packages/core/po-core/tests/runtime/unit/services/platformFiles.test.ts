import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { FileTooLargeError } from '../../../../src/dataTypes/platformFileErrors';
import { readBoundedFile, readTextIfExists, removePath, writeFileAtomic } from '../../../../src/services/platformFiles';

describe('platform file helpers', () => {
  it('retention: bounded reads reject before allocation and close the descriptor', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-bounded-read-'));
    const env = new NodeExecutionEnv({ cwd: root });
    try {
      const target = path.join(root, 'large');
      await fs.writeFile(target, '12345');
      const open = env.openBinaryReader.bind(env);
      const read = vi.fn();
      const close = vi.fn();
      vi.spyOn(env, 'openBinaryReader').mockImplementation(async (...args) => {
        const result = await open(...args);
        if (!result.ok) return result;
        const reader = result.value;
        read.mockImplementation(reader.read.bind(reader));
        close.mockImplementation(reader.close.bind(reader));
        return { ok: true, value: { ...reader, info: reader.info.bind(reader), read, close } };
      });
      await expect(readBoundedFile(env, target, 4, BACKGROUND_CONTEXT)).rejects.toBeInstanceOf(FileTooLargeError);
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(Buffer.from(await readBoundedFile(env, target, 5, BACKGROUND_CONTEXT)).toString()).toBe('12345');
      expect(read).toHaveBeenCalledWith(0, 5, BACKGROUND_CONTEXT);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('writes atomically into new folders, reads back, and treats a missing file as undefined', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-platform-files-'));
    const env = new NodeExecutionEnv({ cwd: root });
    try {
      const target = path.join(root, 'a', 'b', 'file.json');
      expect(await readTextIfExists(env, target, BACKGROUND_CONTEXT)).toBeUndefined();

      await writeFileAtomic(env, target, '{"v":1}', BACKGROUND_CONTEXT, path);
      await writeFileAtomic(env, target, '{"v":2}', BACKGROUND_CONTEXT, path);

      expect(await readTextIfExists(env, target, BACKGROUND_CONTEXT)).toBe('{"v":2}');
      expect(await fs.readdir(path.dirname(target))).toEqual(['file.json']);

      await removePath(env, path.join(root, 'a'), BACKGROUND_CONTEXT);
      await removePath(env, path.join(root, 'a'), BACKGROUND_CONTEXT);
      expect(await readTextIfExists(env, target, BACKGROUND_CONTEXT)).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('hostProcess sets and reads POSIX modes and reports missing files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-node-host-'));
    try {
      const file = path.join(root, 'peers.json');
      await fs.writeFile(file, '{}');
      const { hostProcess } = createNodePlatform();
      if (!hostProcess.fileMode || !hostProcess.setFileMode) throw new Error('Node file mode support is required');
      await hostProcess.setFileMode(file, 0o640);
      expect(await hostProcess.fileMode(file)).toBe(0o640);
      await expect(hostProcess.fileMode(path.join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
