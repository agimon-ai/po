import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { nodeTestInfoFs } from '../../src/container/index.js';
import { createRunSpecTestInfo } from '../../src/services/TestInfoAdapter.js';

describe('createRunSpecTestInfo', () => {
  it('persists body attachments and exposes serializable metadata', async () => {
    const adapter = createRunSpecTestInfo('session-body', 'captures dashboard', path, nodeTestInfoFs());

    await adapter.testInfo.attach('dashboard', {
      body: Buffer.from('image-bytes'),
      contentType: 'image/png',
    });

    const attachments = adapter.getAttachments();
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      name: 'dashboard',
      contentType: 'image/png',
    });
    await expect(readFile(attachments[0].path, 'utf8')).resolves.toBe('image-bytes');
    expect(adapter.testInfo.attachments).toEqual(attachments);
  });

  it('copies path attachments into the runner attachment directory', async () => {
    const sourceDirectory = await mkdtemp(join(tmpdir(), 'browse-tool-attachment-source-'));
    const sourcePath = join(sourceDirectory, 'trace.txt');
    await writeFile(sourcePath, 'trace evidence');
    const adapter = createRunSpecTestInfo('session-path', 'copies trace', path, nodeTestInfoFs());

    await adapter.testInfo.attach('trace', {
      path: sourcePath,
      contentType: 'text/plain',
    });

    const [attachment] = adapter.getAttachments();
    expect(attachment.path).not.toBe(sourcePath);
    await expect(readFile(attachment.path, 'utf8')).resolves.toBe('trace evidence');
  });

  it('rejects invalid attachment sources with a typed capability message', async () => {
    const adapter = createRunSpecTestInfo('session-invalid', 'invalid attachment', path, nodeTestInfoFs());

    await expect(adapter.testInfo.attach('missing', {})).rejects.toThrow('RUN_SPEC_INVALID_ATTACHMENT');
    await expect(
      adapter.testInfo.attach('ambiguous', {
        body: 'content',
        path: '/tmp/content.txt',
      }),
    ).rejects.toThrow('RUN_SPEC_INVALID_ATTACHMENT');
  });

  it('reports unsupported TestInfo properties separately from test failures', () => {
    const adapter = createRunSpecTestInfo('session-unsupported', 'unsupported capability', path, nodeTestInfoFs());

    expect(() => Reflect.get(adapter.testInfo, 'outputPath')).toThrow(
      'RUN_SPEC_UNSUPPORTED_TEST_INFO_CAPABILITY: testInfo.outputPath',
    );
  });
});
