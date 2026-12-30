import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { PO_SHARE_FILE_REMOTE_OFF_MESSAGE } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform, nodeAttachmentFiles } from '@agimon-ai/po-host-node';
import { writeSessionAttachment } from '@agimon-ai/po-session/attachments';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createPublicFileShares,
  openPinned,
  resolveShareable,
  type PublicFileShareFileSystem,
} from '../../../src/services/publicFileShares';

const hostPath = createNodePlatform().path;
const nodePublicFileShareFs: PublicFileShareFileSystem = {
  realpath: fs.promises.realpath,
  lstat: fs.promises.lstat,
  async openReadOnlyNoFollow(filePath) {
    const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    return {
      stat: () => handle.stat(),
      close: () => handle.close(),
      stream: (size) =>
        Readable.toWeb(handle.createReadStream({ start: 0, end: size - 1 })) as ReadableStream<Uint8Array>,
    };
  },
};

const ORIGIN = 'https://remote.example.com';
const TOKEN_URL = /^https:\/\/remote\.example\.com\/mcp-file\/([A-Za-z0-9_-]{43})$/u;
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-shares-'));
  directories.push(root);
  const cwd = path.join(root, 'repo');
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'docs'));
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(cwd, 'docs', 'report.pdf'), '%PDF-1.7 report');
  fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(cwd, '.git', 'config'), '[core]');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside');
  fs.symlinkSync(path.join(root, 'outside.txt'), path.join(cwd, 'escape.txt'));
  fs.symlinkSync(path.join(cwd, '.env'), path.join(cwd, 'env-link.txt'));
  fs.writeFileSync(path.join(cwd, 'large.bin'), '');
  fs.truncateSync(path.join(cwd, 'large.bin'), 25 * 1024 * 1024 + 1);
  let origin: string | undefined = ORIGIN;
  let revision = 1;
  const onNotice = vi.fn();
  const environment = { PI_CODING_AGENT_DIR: agentDir };
  const shares = createPublicFileShares({
    openPinned: (filePath) => openPinned(filePath, nodePublicFileShareFs),
    resolveShareable: (pathApi, request, homeDirectory, environment) =>
      resolveShareable(pathApi, request, homeDirectory, environment, nodePublicFileShareFs),
    path: hostPath,
    homeDirectory: root,
    publicOrigin: () => origin,
    publicOriginRevision: () => revision,
    onNotice,
    environment,
  });
  const mint = (filePath: string, sessionId = 'session-1') =>
    shares.mint({ sessionId, cwd, path: filePath, label: 'agiflow / attach_task_artifact' });
  return {
    root,
    cwd,
    environment,
    shares,
    mint,
    onNotice,
    setOrigin(value: string | undefined) {
      origin = value;
    },
    bumpRevision() {
      revision += 1;
    },
  };
}

function tokenOf(url: string): string {
  const match = TOKEN_URL.exec(url);
  if (match === null) throw new Error(`Unexpected share URL: ${url}`);
  return match[1];
}

async function expectNotFound(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'Not found.' });
}

describe('public file shares', () => {
  it('reserves at most three concurrent downloads after token hashing', async () => {
    const files = fixture();
    const token = tokenOf((await files.mint('docs/report.pdf')).url);
    const responses = await Promise.all(Array.from({ length: 5 }, () => files.shares.serve(token, 'GET')));
    await Promise.all(responses.map((response) => response.arrayBuffer()));
    expect(responses.filter((response) => response.ok)).toHaveLength(3);
    expect(responses.filter((response) => response.status === 404)).toHaveLength(2);
  });

  it('refuses to mint while remote access is off', async () => {
    const files = fixture();
    files.setOrigin(undefined);
    await expect(files.mint('docs/report.pdf')).rejects.toThrow(PO_SHARE_FILE_REMOTE_OFF_MESSAGE);
    expect(PO_SHARE_FILE_REMOTE_OFF_MESSAGE).toBe(
      'Remote access is off, so Po cannot share files with remote MCP servers. Turn it on and retry.',
    );
  });

  it('refuses paths outside the working directory, dot paths, and non-regular files', async () => {
    const files = fixture();
    for (const refused of [
      '../outside.txt',
      path.join(files.root, 'outside.txt'),
      'escape.txt',
      '.env',
      'env-link.txt',
      '.git/config',
      './docs/report.pdf',
      'docs/../docs/report.pdf',
      'docs',
      '.',
      '',
      'docs/report.pdf\0',
      'missing.pdf',
      'large.bin',
    ])
      await expect(files.mint(refused), refused).rejects.toThrow();
    const shared = await files.mint('docs/report.pdf');
    expect(shared).toMatchObject({ fileName: 'report.pdf', mimeType: 'application/pdf', size: 15 });
    expect(shared.url).toMatch(TOKEN_URL);
    expect((await files.mint(path.join(files.cwd, 'docs', 'report.pdf'))).fileName).toBe('report.pdf');
  });

  it('shares a file from the session attachment root but not another session', async () => {
    const files = fixture();
    const attached = await writeSessionAttachment(
      'session-1',
      'scan.png',
      Buffer.from('png'),
      { environment: files.environment, homeDirectory: files.root, path },
      nodeAttachmentFiles,
    );
    const shared = await files.mint(attached.path);
    expect(shared).toMatchObject({ fileName: 'scan.png', mimeType: 'image/png', size: 3 });
    await expect(files.mint(attached.path, 'session-2')).rejects.toThrow();
  });

  it('serves three GETs with free HEADs, then forgets the link', async () => {
    const files = fixture();
    const shared = await files.mint('docs/report.pdf');
    expect(shared.maxDownloads).toBe(3);
    const token = tokenOf(shared.url);
    const head = await files.shares.serve(token, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get('content-length')).toBe('15');
    for (let use = 0; use < 3; use += 1) {
      const response = await files.shares.serve(token, 'GET');
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('%PDF-1.7 report');
    }
    await expectNotFound(await files.shares.serve(token, 'GET'));
    await expectNotFound(await files.shares.serve(token, 'HEAD'));
  });

  it('answers with inert download headers only', async () => {
    const files = fixture();
    fs.writeFileSync(path.join(files.cwd, "naïve 'report'.pdf"), 'pdf');
    const token = tokenOf((await files.mint("naïve 'report'.pdf")).url);
    const response = await files.shares.serve(token, 'GET');
    expect(Object.fromEntries(response.headers.entries())).toEqual({
      'accept-ranges': 'none',
      'cache-control': 'no-store, private',
      'content-disposition': "attachment; filename*=UTF-8''na%C3%AFve%20%27report%27.pdf",
      'content-length': '3',
      'content-security-policy': "sandbox; default-src 'none'",
      'content-type': 'application/octet-stream',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
    });
    await response.arrayBuffer();
  });

  it('expires links after ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const files = fixture();
    const now = Date.now();
    const shared = await files.mint('docs/report.pdf');
    expect(shared.expiresAt).toBe(now + 10 * 60 * 1000);
    const token = tokenOf(shared.url);
    vi.setSystemTime(shared.expiresAt - 1);
    expect((await files.shares.serve(token, 'HEAD')).status).toBe(200);
    vi.setSystemTime(Date.now() + 1);
    await expectNotFound(await files.shares.serve(token, 'GET'));
  });

  it('forgets links when the tunnel revision changes or remote access turns off', async () => {
    const files = fixture();
    const first = tokenOf((await files.mint('docs/report.pdf')).url);
    files.bumpRevision();
    await expectNotFound(await files.shares.serve(first, 'GET'));
    const second = tokenOf((await files.mint('docs/report.pdf')).url);
    files.setOrigin(undefined);
    await expectNotFound(await files.shares.serve(second, 'GET'));
    files.setOrigin(ORIGIN);
    await expectNotFound(await files.shares.serve(second, 'GET'));
  });

  it.each(['revoke', 'disable', 'revision', 'expire'] as const)(
    'refuses an in-flight final GET after %s and closes its handle',
    async (change) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const files = fixture();
      const shared = await files.mint('docs/report.pdf');
      const token = tokenOf(shared.url);
      for (let use = 0; use < 2; use += 1) await (await files.shares.serve(token, 'GET')).arrayBuffer();
      let markOpened!: () => void;
      const opened = new Promise<void>((resolve) => {
        markOpened = resolve;
      });
      let resumeOpen!: () => void;
      const resume = new Promise<void>((resolve) => {
        resumeOpen = resolve;
      });
      const open = fs.promises.open.bind(fs.promises);
      const closed = vi.fn();
      vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args);
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          closed();
          await close();
        });
        markOpened();
        await resume;
        return handle;
      });
      const pending = files.shares.serve(token, 'GET');
      await opened;
      if (change === 'revoke') shared.revoke();
      else if (change === 'disable') files.setOrigin(undefined);
      else if (change === 'revision') files.bumpRevision();
      else vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      resumeOpen();
      await expectNotFound(await pending);
      expect(closed).toHaveBeenCalledOnce();
    },
  );

  it('refuses a file whose identity changed after the link was minted', async () => {
    const files = fixture();
    const target = path.join(files.cwd, 'docs', 'report.pdf');
    const swapped = tokenOf((await files.mint('docs/report.pdf')).url);
    fs.writeFileSync(path.join(files.cwd, 'docs', 'other.pdf'), '%PDF-1.7 others');
    fs.renameSync(path.join(files.cwd, 'docs', 'other.pdf'), target);
    await expectNotFound(await files.shares.serve(swapped, 'GET'));

    const linked = tokenOf((await files.mint('docs/report.pdf')).url);
    fs.rmSync(target);
    fs.symlinkSync(path.join(files.root, 'outside.txt'), target);
    await expectNotFound(await files.shares.serve(linked, 'GET'));

    fs.rmSync(target);
    fs.writeFileSync(target, '%PDF-1.7 report');
    const grown = tokenOf((await files.mint('docs/report.pdf')).url);
    fs.appendFileSync(target, ' and more');
    await expectNotFound(await files.shares.serve(grown, 'GET'));
  });

  it('refuses a link whose parent directory was swapped for a symlink', async () => {
    const files = fixture();
    const token = tokenOf((await files.mint('docs/report.pdf')).url);
    fs.renameSync(path.join(files.cwd, 'docs'), path.join(files.root, 'moved-docs'));
    fs.symlinkSync(path.join(files.root, 'moved-docs'), path.join(files.cwd, 'docs'));
    await expectNotFound(await files.shares.serve(token, 'GET'));
  });

  it('revokes a link and caps live links per session', async () => {
    const files = fixture();
    const first = await files.mint('docs/report.pdf');
    first.revoke();
    first.revoke();
    await expectNotFound(await files.shares.serve(tokenOf(first.url), 'GET'));
    const live = await Promise.all(Array.from({ length: 16 }, () => files.mint('docs/report.pdf')));
    await expect(files.mint('docs/report.pdf')).rejects.toThrow(/16/u);
    expect((await files.mint('docs/report.pdf', 'session-2')).url).toMatch(TOKEN_URL);
    live[0].revoke();
    expect((await files.mint('docs/report.pdf')).url).toMatch(TOKEN_URL);
  });

  it('answers malformed and unknown tokens with the same 404', async () => {
    const files = fixture();
    await files.mint('docs/report.pdf');
    await expectNotFound(await files.shares.serve('A'.repeat(43), 'GET'));
    await expectNotFound(await files.shares.serve('../../etc/passwd', 'GET'));
    await expectNotFound(await files.shares.serve('', 'HEAD'));
  });

  it('never tells onNotice the token or the URL', async () => {
    const files = fixture();
    const shared = await files.mint('docs/report.pdf');
    const token = tokenOf(shared.url);
    await (await files.shares.serve(token, 'GET')).arrayBuffer();
    shared.revoke();
    files.setOrigin(undefined);
    await files.mint('docs/report.pdf').catch(() => undefined);
    expect(files.onNotice).toHaveBeenCalled();
    for (const [message] of files.onNotice.mock.calls as [string][]) {
      expect(message).not.toContain(token);
      expect(message).not.toContain('/mcp-file/');
    }
  });

  it('fails closed when publicFileShareFs is not injected', async () => {
    const files = fixture();
    await expect(
      resolveShareable(
        hostPath,
        { sessionId: 's', cwd: files.cwd, path: 'docs/report.pdf', label: 'test' },
        files.root,
        files.environment,
      ),
    ).rejects.toThrow('Public file sharing requires options.publicFileShareFs.');
    expect(await openPinned(path.join(files.cwd, 'docs', 'report.pdf'))).toBeUndefined();
  });
});

describe('trusted registered file admission', () => {
  async function registered(files: ReturnType<typeof fixture>) {
    const open = vi.fn(async () => {
      const handle = await fs.promises.open(path.join(files.cwd, 'large.bin'), 'r');
      const stat = await handle.stat();
      return {
        identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'),
        size: stat.size,
        close: () => handle.close(),
        stream: () =>
          Readable.toWeb(handle.createReadStream({ start: 0, end: stat.size - 1 })) as ReadableStream<Uint8Array>,
      };
    });
    return { fileName: 'registered.bin', open };
  }

  it('keeps ordinary limits while streaming registered files above 25 MiB with cancellation', async () => {
    const files = fixture();
    await expect(files.mint('large.bin')).rejects.toThrow(/25 MB/u);
    const descriptor = await registered(files);
    const share = await files.shares.mintRegistered('session-1', descriptor);
    expect(descriptor.open).toHaveBeenCalledTimes(1);
    const response = await files.shares.serve(tokenOf(share.url), 'GET');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(25 * 1024 * 1024 + 1));
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeLessThan(1024 * 1024);
    await reader.cancel();
    expect(descriptor.open).toHaveBeenCalledTimes(2);
    expect(files.onNotice.mock.calls.flat().join(' ')).not.toContain(share.url);
  });

  it('revalidates HEAD and GET and refuses changed identity, deleted files and host refusal', async () => {
    for (const change of ['changed', 'deleted', 'host-refusal']) {
      const files = fixture();
      const descriptor = await registered(files);
      const share = await files.shares.mintRegistered('session-1', descriptor);
      expect((await files.shares.serve(tokenOf(share.url), 'HEAD')).status).toBe(200);
      if (change === 'changed') fs.appendFileSync(path.join(files.cwd, 'large.bin'), 'x');
      if (change === 'deleted') fs.unlinkSync(path.join(files.cwd, 'large.bin'));
      if (change === 'host-refusal') descriptor.open.mockRejectedValue(new Error('Owner or containment refused'));
      await expectNotFound(await files.shares.serve(tokenOf(share.url), 'GET'));
    }
  });

  it('retains GET limit, revocation and tunnel revision for registered downloads', async () => {
    const files = fixture();
    const descriptor = await registered(files);
    const share = await files.shares.mintRegistered('session-1', descriptor);
    for (let index = 0; index < 3; index += 1) {
      const response = await files.shares.serve(tokenOf(share.url), 'GET');
      expect(response.status).toBe(200);
      await response.body!.cancel();
    }
    await expectNotFound(await files.shares.serve(tokenOf(share.url), 'GET'));
    const revoked = await files.shares.mintRegistered('session-1', descriptor);
    revoked.revoke();
    await expectNotFound(await files.shares.serve(tokenOf(revoked.url), 'GET'));
    const stale = await files.shares.mintRegistered('session-1', descriptor);
    files.bumpRevision();
    await expectNotFound(await files.shares.serve(tokenOf(stale.url), 'GET'));
  });

  it('expires registered downloads after 10 minutes and rejects revoked visibility on redemption', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const files = fixture();
    let visible = true;
    const base = await registered(files);
    const descriptor = {
      fileName: 'report.md',
      open: vi.fn(async () => {
        if (!visible) throw new Error('This workflow file is private.');
        return base.open();
      }),
    };
    const share = await files.shares.mintRegistered('session-1', descriptor);
    const token = tokenOf(share.url);

    // Revoking visibility after mint refuses redemption
    visible = false;
    await expectNotFound(await files.shares.serve(token, 'GET'));

    // Restoring visibility still fails after 10-minute expiry
    visible = true;
    vi.setSystemTime(Date.now() + 10 * 60 * 1000);
    await expectNotFound(await files.shares.serve(token, 'GET'));
  });
});
