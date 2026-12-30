import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoComputerUseSessionAccess, PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { ComputerUseRecordingStore } from '../../src/builders/server/computerUseRecordings';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-recording-test-'));
  directories.push(root);
  const staging = path.join(root, 'staging');
  const grant = path.join(staging, 'grant');
  await fs.mkdir(grant, { recursive: true, mode: 0o700 });
  await fs.chmod(staging, 0o700);
  const source = path.join(grant, 'recording.mp4');
  await fs.writeFile(source, 'movie bytes', { mode: 0o600 });
  const store = new ComputerUseRecordingStore(path.join(root, 'recordings'), staging);
  const receipt = {
    stopped: true,
    artifact: {
      kind: 'screen_recording',
      path: source,
      contentType: 'video/mp4',
      audioScope: 'target_application',
    },
  };
  return { root, source, store, receipt, staging, grant };
}

describe('native recording storage', () => {
  it('does not let a forgotten import evict its replacement with the same IDs', async () => {
    const { store, receipt } = await fixture();
    const stale = store.importStop('session', 'grant', receipt);
    await store.forgetSession('session');
    const replacement = store.importStop('session', 'grant', receipt);
    await expect(stale).rejects.toThrow('Native recording import failed.');
    const result = await replacement;
    expect(await store.importStop('session', 'grant', receipt)).toEqual(result);
    await store.close();
  });

  it('delivers an imported IPC receipt through the broker and authorized artifact route', async () => {
    const { root, store, receipt } = await fixture();
    const stopped = (await store.importStop('session', 'grant', receipt)) as {
      artifact: { artifactId: string; sizeBytes: number };
    };
    // Load the peer implementation at runtime so this boundary test does not
    // include another package's sources in the CLI TypeScript project.
    const peerUrl = new URL('../../../../modes/po-computer-use/src/services/computerUseApi/index.ts', import.meta.url)
      .href;
    const { createComputerUseApi } = (await import(peerUrl)) as {
      createComputerUseApi(options: {
        sessionId: string;
        hubToken: string;
        directEvents: PoDirectEventBus;
        desktop: PoComputerUseSessionAccess;
        publishRecording(requestId: string, artifact: typeof stopped.artifact): Promise<string>;
      }): {
        activateApproved(
          approval: string,
          target: { scope: 'desktop' },
          access: string[],
          trace: boolean,
        ): { requestId: string };
        fetch(request: Request): Promise<Response>;
        state(): { artifact?: unknown };
        close(): void;
      };
    };
    const destination = path.join(root, 'session-copy.mp4');
    const publishRecording = vi.fn(async (_requestId: string, artifact: typeof stopped.artifact) => {
      const response = await store.read('session', artifact.artifactId, 'bytes=0-' + (artifact.sizeBytes - 1));
      if (response.status !== 206) throw new Error('Recording import unavailable.');
      await fs.writeFile(destination, new Uint8Array(await response.arrayBuffer()));
      return 'artifact:session-copy.mp4';
    });
    const broker = createComputerUseApi({
      publishRecording,
      sessionId: 'session',
      hubToken: 'hub',
      directEvents: {
        publish() {},
        subscribe: () => () => undefined,
        close() {},
      },
      desktop: {
        available: true,
        authorize: (headers) => headers.get('x-po-desktop') === 'proof',
        claim() {},
        claimApproved: vi.fn(),
        subscribe: () => () => undefined,
        fetchRecording: (id, range) => store.read('session', id, range),
      },
    });
    const headers = { authorization: 'Bearer hub' };
    const post = (body: unknown) =>
      broker.fetch(
        new Request('http://host/hub/stop', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
      );
    expect((await post({ artifact: stopped.artifact })).status).toBe(409);
    expect(publishRecording).not.toHaveBeenCalled();
    const { requestId } = broker.activateApproved('approval', { scope: 'desktop' }, ['see', 'record'], false);
    expect((await broker.fetch(new Request('http://host/hub/activation', { headers }))).ok).toBe(true);
    expect((await post({ host: { grantId: 'grant' } })).ok).toBe(true);
    expect((await post({ stoppedGrantId: 'grant', artifact: stopped.artifact })).ok).toBe(true);
    await vi.waitFor(() => expect(broker.state().artifact).toMatchObject(stopped.artifact));
    expect(publishRecording).toHaveBeenCalledWith(requestId, expect.objectContaining(stopped.artifact));
    expect(await fs.readFile(destination, 'utf8')).toBe('movie bytes');
    expect((await post({})).ok).toBe(true);
    expect(publishRecording).toHaveBeenCalledOnce();
    expect(broker.state().artifact).toMatchObject(stopped.artifact);
    const url = `http://host/artifact?artifactId=${stopped.artifact.artifactId}&offset=0`;
    expect((await broker.fetch(new Request(url))).status).toBe(404);
    const response = await broker.fetch(new Request(url, { headers: { 'x-po-desktop': 'proof' } }));
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('movie bytes');
    expect(
      (
        await broker.fetch(
          new Request(url.replace('offset=0', 'offset=-1'), {
            headers: { 'x-po-desktop': 'proof' },
          }),
        )
      ).status,
    ).toBe(400);
    await store.close();
    broker.close();
  });
  it('imports native-shaped receipts once and reads only bounded session-owned bytes', async () => {
    const { store, receipt, source } = await fixture();
    const stopped = (await store.importStop('session', 'grant', receipt)) as {
      artifact: { artifactId: string; sizeBytes: number; status: string };
    };
    expect(stopped.artifact).toMatchObject({ sizeBytes: 11, status: 'ready' });
    expect(JSON.stringify(stopped)).not.toContain(source);
    expect(await store.importStop('session', 'grant', receipt)).toEqual(stopped);
    await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    const response = await store.read('session', stopped.artifact.artifactId, 'bytes=0-1048575');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 0-10/11');
    expect(await response.text()).toBe('movie bytes');
    expect((await store.read('other', stopped.artifact.artifactId, 'bytes=0-1')).status).toBe(404);
    expect((await store.read('session', stopped.artifact.artifactId, 'bytes=0-1048576')).status).toBe(416);
    await store.close();
    expect((await store.read('session', stopped.artifact.artifactId, 'bytes=0-1')).status).toBe(404);
  });

  it('does not retain an import racing session closure, including during the atomic rename', async () => {
    const { store, receipt, root } = await fixture();
    const rename = cliHost.hostControlFiles.rename;
    vi.spyOn(cliHost.hostControlFiles, 'rename').mockImplementation(async (source, destination) => {
      await store.forgetSession('session');
      return rename(source, destination);
    });
    await expect(store.importStop('session', 'grant', receipt)).rejects.toThrow('Native recording import failed.');
    expect(await fs.readdir(path.join(root, 'recordings'))).toEqual([]);
    await store.close();
  });

  it('expires recordings after retention and removes their stored bytes', async () => {
    const { store, receipt, root } = await fixture();
    const stopped = (await store.importStop('session', 'grant', receipt)) as {
      artifact: { artifactId: string };
    };
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000 + 1);
    expect((await store.read('session', stopped.artifact.artifactId, 'bytes=0-1')).status).toBe(404);
    expect(await fs.readdir(path.join(root, 'recordings'))).toEqual([]);
    await store.close();
  });

  it('evicts the oldest recording at the count quota and shares concurrent imports', async () => {
    const { store, receipt, staging, root } = await fixture();
    const first = (await Promise.all([
      store.importStop('session', 'grant', receipt),
      store.importStop('session', 'grant', receipt),
    ])) as { artifact: { artifactId: string } }[];
    expect(first[0]).toEqual(first[1]);
    for (let index = 1; index <= 8; index++) {
      const grantId = `grant-${index}`;
      const directory = path.join(staging, grantId);
      await fs.mkdir(directory, { mode: 0o700 });
      const source = path.join(directory, 'recording.mp4');
      await fs.writeFile(source, 'movie bytes', { mode: 0o600 });
      await store.importStop('session', grantId, {
        ...receipt,
        artifact: { ...receipt.artifact, path: source },
      });
    }
    expect((await store.read('session', first[0]!.artifact.artifactId, 'bytes=0-1')).status).toBe(404);
    expect(await fs.readdir(path.join(root, 'recordings'))).toHaveLength(8);
    await store.close();
  });

  it('returns unavailable rather than throwing if a stored recording disappears', async () => {
    const { store, receipt, root } = await fixture();
    const stopped = (await store.importStop('session', 'grant', receipt)) as {
      artifact: { artifactId: string };
    };
    await fs.unlink(path.join(root, 'recordings', `${stopped.artifact.artifactId}.mp4`));
    expect((await store.read('session', stopped.artifact.artifactId, 'bytes=0-1')).status).toBe(410);
    await store.close();
  });

  it.each(['path', 'symlink', 'directory', 'size', 'permissions'])(
    'rejects invalid %s without disclosing paths',
    async (attack) => {
      const { store, receipt, source, root, grant } = await fixture();
      if (attack === 'path') receipt.artifact.path = path.join(root, 'foreign.mp4');
      if (attack === 'symlink') {
        await fs.unlink(source);
        await fs.symlink(path.join(root, 'foreign.mp4'), source);
      }
      if (attack === 'directory') {
        await fs.unlink(source);
        await fs.mkdir(source);
      }
      if (attack === 'size') await fs.truncate(source, 1024 * 1024 * 1024 + 1);
      if (attack === 'permissions') await fs.chmod(grant, 0o755);
      await expect(store.importStop('session', 'grant', receipt)).rejects.toThrow('Native recording import failed.');
    },
  );

  it('imports a recording that includes the microphone, and refuses an unknown audio scope', async () => {
    const included = await fixture();
    included.receipt.artifact.audioScope = 'target_application_and_microphone';
    await expect(included.store.importStop('session', 'grant', included.receipt)).resolves.toMatchObject({
      stopped: true,
    });
    const unknown = await fixture();
    unknown.receipt.artifact.audioScope = 'whole_system';
    await expect(unknown.store.importStop('session', 'grant', unknown.receipt)).rejects.toThrow();
  });

  describe('consented trace artifacts', () => {
    function png(width: number, height: number): Buffer {
      const header = Buffer.alloc(33);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header);
      header.writeUInt32BE(13, 8);
      header.write('IHDR', 12, 'latin1');
      header.writeUInt32BE(width, 16);
      header.writeUInt32BE(height, 20);
      return header;
    }
    async function traced(jsonl = '{"sequence":1,"actionKind":"press"}\n', image = png(40, 30)) {
      const base = await fixture();
      await fs.writeFile(path.join(base.grant, 'trace.jsonl'), jsonl, {
        mode: 0o600,
      });
      await fs.writeFile(path.join(base.grant, 'window-0.png'), image, {
        mode: 0o600,
      });
      const receipt = {
        ...base.receipt,
        trace: {
          kind: 'trace_jsonl',
          path: path.join(base.grant, 'trace.jsonl'),
          contentType: 'application/x-ndjson',
        },
        windows: [
          {
            kind: 'window_png',
            path: path.join(base.grant, 'window-0.png'),
            contentType: 'image/png',
            sequence: 0,
            width: 40,
            height: 30,
          },
        ],
      };
      return { ...base, receipt };
    }

    it('imports JSONL and exact-window PNGs only when consent is passed, reading them with their own type', async () => {
      const { store, receipt, grant } = await traced();
      const result = (await store.importStop('session', 'grant', receipt, {
        trace: true,
      })) as {
        artifact: {
          trace: { artifactId: string; sizeBytes: number };
          windows: { artifactId: string; sequence: number }[];
        };
      };
      const trace = await store.read('session', result.artifact.trace.artifactId, 'bytes=0-1048575');
      expect(trace.headers.get('content-type')).toBe('application/x-ndjson');
      expect(await trace.text()).toContain('"press"');
      const window = await store.read('session', result.artifact.windows[0]!.artifactId, 'bytes=0-1048575');
      expect(window.headers.get('content-type')).toBe('image/png');
      expect((await store.read('other', result.artifact.trace.artifactId, 'bytes=0-1')).status).toBe(404);
      await expect(fs.stat(grant)).rejects.toMatchObject({ code: 'ENOENT' });
      await store.close();
    });

    it('discards trace extras without consent', async () => {
      const { store, receipt, root, grant } = await traced();
      const result = (await store.importStop('session', 'grant', receipt)) as {
        artifact: Record<string, unknown>;
      };
      expect(result.artifact).not.toHaveProperty('trace');
      expect(result.artifact).not.toHaveProperty('windows');
      expect(await fs.readdir(path.join(root, 'recordings'))).toHaveLength(1);
      await expect(fs.stat(grant)).rejects.toMatchObject({ code: 'ENOENT' });
      await store.close();
    });

    it.each([
      ['a refmap key', '{"refMap":{"e1":"x"}}\n'],
      ['nested html', '{"a":{"html":"x"}}\n'],
      ['markup text', '{"note":"<script>alert(1)</script>"}\n'],
      ['a non-object line', '[1]\n'],
      ['invalid JSON', 'nope\n'],
    ])('fails closed on %s and keeps nothing', async (_name, jsonl) => {
      const { store, receipt, root } = await traced(jsonl);
      await expect(store.importStop('session', 'grant', receipt, { trace: true })).rejects.toThrow(
        'Native recording import failed.',
      );
      expect(await fs.readdir(path.join(root, 'recordings'))).toEqual([]);
      await store.close();
    });

    it('rejects a PNG whose size is not the reported window, and foreign paths', async () => {
      const wrong = await traced(undefined, png(41, 30));
      await expect(
        wrong.store.importStop('session', 'grant', wrong.receipt, {
          trace: true,
        }),
      ).rejects.toThrow();
      const foreign = await traced();
      foreign.receipt.windows[0]!.path = path.join(foreign.root, 'other.png');
      await expect(
        foreign.store.importStop('session', 'grant', foreign.receipt, {
          trace: true,
        }),
      ).rejects.toThrow();
      const many = await traced();
      many.receipt.windows = Array.from({ length: 33 }, (_, sequence) => ({
        ...many.receipt.windows[0]!,
        sequence,
      }));
      await expect(
        many.store.importStop('session', 'grant', many.receipt, {
          trace: true,
        }),
      ).rejects.toThrow();
    });
  });
});

it('requires exact ephemeral receipts and isolates video-only Live audio scope from legacy', async () => {
  const { store, receipt } = await fixture();
  try {
    for (const invalid of [receipt, { stopped: true, trace: {} }, { stopped: false }])
      await expect(store.importStop('s', 'grant', invalid, { liveRetention: 'ephemeral' })).rejects.toThrow();
    await expect(store.importStop('s', 'grant', { stopped: true }, { liveRetention: 'ephemeral' })).resolves.toEqual({
      stopped: true,
    });
    for (const invalid of [receipt, { stopped: true }])
      await expect(store.importStop('s', 'grant', invalid, { liveRetention: 'record' })).rejects.toThrow();
    receipt.artifact.audioScope = 'none';
    await expect(store.importStop('s', 'grant', receipt)).rejects.toThrow();
    await expect(store.importStop('s', 'grant', receipt, { liveRetention: 'record' })).resolves.toMatchObject({
      stopped: true,
      artifact: { status: 'ready', sizeBytes: 11 },
    });
  } finally {
    await store.close();
  }
});

describe('pinned temporary descriptor safety (#328)', () => {
  it('keeps one wx 0o600 descriptor pinned across chunks, short writes, sync, and closes before rename', async () => {
    const { store, receipt, source, root } = await fixture();
    const payload = Buffer.alloc(1024 * 1024 + 17);
    payload.fill(0x61);
    payload.subarray(1024 * 1024).fill(0x62);
    await fs.writeFile(source, payload, { mode: 0o600 });

    const events: string[] = [];
    let openedPath = '';
    const open = cliHost.hostControlFiles.open;
    const openSpy = vi.spyOn(cliHost.hostControlFiles, 'open').mockImplementation(async (target, flags, mode) => {
      events.push('open');
      openedPath = String(target);
      expect(flags).toBe('wx');
      expect(mode).toBe(0o600);
      const handle = await open(target, flags, mode);
      let firstWrite = true;
      const write = handle.write.bind(handle);
      const sync = handle.sync.bind(handle);
      const close = handle.close.bind(handle);
      return Object.assign(handle, {
        write: async (
          buffer: Parameters<typeof handle.write>[0],
          offset?: number | null,
          length?: number | null,
          position?: number | null,
        ) => {
          events.push('write');
          if (typeof buffer === 'string') return await write(buffer, position);
          if (firstWrite && typeof offset === 'number' && typeof length === 'number') {
            firstWrite = false;
            return await write(buffer, offset, Math.floor(length / 2), position);
          }
          return await write(buffer, offset, length, position);
        },
        sync: async () => {
          events.push('sync');
          return await sync();
        },
        close: async () => {
          events.push('close');
          return await close();
        },
      });
    });
    const rename = cliHost.hostControlFiles.rename;
    vi.spyOn(cliHost.hostControlFiles, 'rename').mockImplementation(async (from, to) => {
      events.push('rename');
      return await rename(from, to);
    });

    const stopped = (await store.importStop('session', 'grant', receipt)) as {
      artifact: { artifactId: string; sizeBytes: number };
    };
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(stopped.artifact.sizeBytes).toBe(payload.byteLength);
    expect(events.slice(-3)).toEqual(['sync', 'close', 'rename']);
    expect(events.filter((e) => e === 'write').length).toBeGreaterThanOrEqual(3);
    const stored = await fs.readFile(path.join(root, 'recordings', `${stopped.artifact.artifactId}.mp4`));
    expect(stored.equals(payload)).toBe(true);
    await expect(fs.stat(openedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await store.close();
  });

  it('rejects a zero-byte source without opening a temporary file', async () => {
    const { store, receipt, source } = await fixture();
    await fs.writeFile(source, '', { mode: 0o600 });
    const openSpy = vi.spyOn(cliHost.hostControlFiles, 'open');
    await expect(store.importStop('session', 'grant', receipt)).rejects.toThrow('Native recording import failed.');
    expect(openSpy).not.toHaveBeenCalled();
    await store.close();
  });

  it('fails closed, closes the descriptor, and removes temporary when write makes zero progress', async () => {
    const { store, receipt, root } = await fixture();
    let closed = false;
    const open = cliHost.hostControlFiles.open;
    vi.spyOn(cliHost.hostControlFiles, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      const close = handle.close.bind(handle);
      return Object.assign(handle, {
        write: async (buffer: Parameters<typeof handle.write>[0]) => ({ bytesWritten: 0, buffer }),
        close: async () => {
          closed = true;
          return await close();
        },
      });
    });
    await expect(store.importStop('session', 'grant', receipt)).rejects.toThrow('Native recording import failed.');
    expect(closed).toBe(true);
    expect(await fs.readdir(path.join(root, 'recordings'))).toEqual([]);
    await store.close();
  });

  it('does not delete a pre-existing temporary file when exclusive open fails', async () => {
    const { store, receipt } = await fixture();
    let temporaryPath = '';
    vi.spyOn(cliHost.hostControlFiles, 'open').mockImplementation(async (target) => {
      temporaryPath = String(target);
      await fs.writeFile(temporaryPath, 'existing', { mode: 0o600 });
      const err = Object.assign(new Error('File exists'), { code: 'EEXIST' });
      throw err;
    });
    await expect(store.importStop('session', 'grant', receipt)).rejects.toThrow('Native recording import failed.');
    expect(await fs.readFile(temporaryPath, 'utf8')).toBe('existing');
    await store.close();
  });
});
