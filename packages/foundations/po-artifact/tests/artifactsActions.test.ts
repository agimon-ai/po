import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PO_API_CALLER_ACCESS_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  PO_SHARE_FILE_REMOTE_OFF_MESSAGE,
  type PoRegisteredFile,
} from '@agimon-ai/po-core/packageApi';
import { nodeArtifactFiles } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { artifactRoot, openArtifactDownload, resolveArtifactRevealPath } from '../src/services/artifactFiles';
import { createArtifactStorage } from '../src/services/artifacts';
import { createArtifactApi } from '../src/services/artifactsApi';
import { testPath } from './testPath';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function setupHost(workflowVisible?: (relativePath: string, kind: 'file' | 'directory') => boolean) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'po-artifact-actions-')));
  homes.push(home);
  const environment = { HOME: home };
  const root = artifactRoot(testPath, 'session_1', environment);
  mkdirSync(root, { recursive: true });
  const storage = {
    ...createArtifactStorage(testPath, environment, nodeArtifactFiles),
    ...(workflowVisible ? { workflowVisible } : {}),
  };
  return { home, environment, root, storage };
}

const LOCAL_HEADERS: Record<string, string> = {
  [PO_API_CALLER_LOCALITY_HEADER]: 'local',
  [PO_API_CALLER_STEP_UP_HEADER]: 'not-required',
};

const REMOTE_OWNER_HEADERS: Record<string, string> = {
  [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
  [PO_API_CALLER_DEVICE_ID_HEADER]: 'dev-1',
  [PO_API_CALLER_STEP_UP_HEADER]: 'verified',
  [PO_API_CALLER_ACCESS_HEADER]: 'owner',
};

const REMOTE_MEMBER_HEADERS: Record<string, string> = {
  [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
  [PO_API_CALLER_DEVICE_ID_HEADER]: 'dev-2',
  [PO_API_CALLER_STEP_UP_HEADER]: 'verified',
  [PO_API_CALLER_ACCESS_HEADER]: 'member',
};

const FEDERATED_HEADERS: Record<string, string> = {
  [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
  [PO_API_CALLER_DEVICE_ID_HEADER]: 'dev-3',
  [PO_API_CALLER_STEP_UP_HEADER]: 'verified',
  [PO_API_CALLER_ACCESS_HEADER]: 'owner',
  [PO_API_CALLER_FEDERATION_HEADER]: JSON.stringify({
    principal: { issuer: 'https://id.test', subject: 'u-1' },
    org: 'org-1',
    device: { keyId: 'k-1' },
    via: { callingHostId: 'host-2', grantId: 'grant-1' },
  }),
};

it('only reads the admitted environment when a session first uses its artifact routes', async () => {
  const { environment, storage } = setupHost();
  const read = vi.fn(() => environment);
  const api = createArtifactApi(testPath, storage);
  const start = (sessionId: string) =>
    api.start({
      scope: 'session',
      sessionId,
      onNotice: vi.fn(),
      get environment() {
        return read();
      },
    });
  const idle = start('session_2');
  const active = start('session_1');
  idle.close();
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) {
    const response = await active.fetch(new Request('http://po.test/actions') as never);
    expect(response.status).toBe(200);
  }
  active.close();
  expect(read).toHaveBeenCalledOnce();
});
describe('artifact actions API (/actions, /reveal, /share)', () => {
  it('reports /actions availability by caller locality, owner status, and host capabilities with no-store', async () => {
    const { environment, storage } = setupHost();
    let hasReveal = true;
    const revealFile = vi.fn(async () => undefined);
    const shareRegisteredFile = vi.fn(async () => ({
      url: 'https://remote.test/share/tok',
      fileName: 'notes.md',
      mimeType: 'text/markdown',
      size: 11,
      expiresAt: Date.now() + 600_000,
      maxDownloads: 3,
      revoke: vi.fn(),
    }));
    const route = createArtifactApi(
      testPath,
      storage,
      () => undefined,
      () => (hasReveal ? revealFile : undefined),
    ).start({
      scope: 'session',
      sessionId: 'session_1',
      environment,
      onNotice: vi.fn(),
      shareRegisteredFile,
    });

    const check = async (headers?: Record<string, string>) => {
      const response = await route.fetch(new Request('http://po.test/actions', { headers }) as never);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      return response.json();
    };

    expect(await check(LOCAL_HEADERS)).toEqual({ reveal: true, share: true });
    expect(await check(REMOTE_OWNER_HEADERS)).toEqual({ reveal: false, share: true });
    expect(await check(REMOTE_MEMBER_HEADERS)).toEqual({ reveal: false, share: false });
    expect(await check(FEDERATED_HEADERS)).toEqual({ reveal: false, share: false });
    expect(await check({})).toEqual({ reveal: false, share: false });

    hasReveal = false;
    expect(await check(LOCAL_HEADERS)).toEqual({ reveal: false, share: true });
  });

  it('reveals only regular non-workflow current-session files for local callers with live capability', async () => {
    const { home, environment, root, storage } = setupHost(() => true);
    const report = path.join(root, 'report.md');
    writeFileSync(report, 'summary');
    mkdirSync(path.join(root, 'nested'), { recursive: true });
    mkdirSync(path.join(root, 'workflow'), { recursive: true });
    writeFileSync(path.join(root, 'workflow', 'published.md'), 'public workflow output');
    const outside = path.join(home, 'secret.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, path.join(root, 'leaf-link.txt'));
    symlinkSync(home, path.join(root, 'dir-link'));

    let revealAvailable = true;
    const revealFile = vi.fn(async () => undefined);
    const route = createArtifactApi(
      testPath,
      storage,
      () => undefined,
      () => (revealAvailable ? revealFile : undefined),
    ).start({
      scope: 'session',
      sessionId: 'session_1',
      environment,
      onNotice: vi.fn(),
    });

    const postReveal = (body: unknown, headers: Record<string, string> = LOCAL_HEADERS) =>
      route.fetch(
        new Request('http://po.test/reveal', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        }) as never,
      );

    // Valid local reveal
    const ok = await postReveal({ path: 'report.md' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(revealFile).toHaveBeenCalledTimes(1);
    expect(revealFile).toHaveBeenCalledWith(report, expect.any(AbortSignal));

    // Remote / missing / malformed caller stamps rejected
    expect((await postReveal({ path: 'report.md' }, REMOTE_OWNER_HEADERS)).status).toBe(403);
    expect((await postReveal({ path: 'report.md' }, {})).status).toBe(403);
    expect((await postReveal({ path: 'report.md' }, { [PO_API_CALLER_LOCALITY_HEADER]: 'local' })).status).toBe(403);

    // Invalid paths, traversal, directories, symlinks, and even published workflow files rejected
    expect((await postReveal({ path: '../secret.txt' })).status).toBe(400);
    expect((await postReveal({ path: '/etc/passwd' })).status).toBe(400);
    expect((await postReveal({ path: 'nested' })).status).toBe(404);
    expect((await postReveal({ path: 'leaf-link.txt' })).status).toBe(403);
    expect((await postReveal({ path: 'dir-link/secret.txt' })).status).toBe(403);
    expect((await postReveal({ path: 'workflow/published.md' })).status).toBe(403);

    // Capability gone -> 503
    revealAvailable = false;
    expect((await postReveal({ path: 'report.md' })).status).toBe(503);
    expect(revealFile).toHaveBeenCalledTimes(1);

    // Direct helper rejects reserved workflow directories even when workflowVisible returns true
    await expect(
      resolveArtifactRevealPath(testPath, root, 'workflow/published.md', nodeArtifactFiles),
    ).rejects.toMatchObject({
      status: 403,
    });
  });

  it('mints temporary links only for owner callers, guards symlinks/workflow/size, and sanitizes errors', async () => {
    const { home, environment, root, storage } = setupHost((rel) => rel === 'workflow/public.txt');
    writeFileSync(path.join(root, 'notes.md'), 'hello share');
    mkdirSync(path.join(root, 'workflow'), { recursive: true });
    writeFileSync(path.join(root, 'workflow', 'public.txt'), 'public');
    writeFileSync(path.join(root, 'workflow', 'private.txt'), 'private');
    const outside = path.join(home, 'outside.txt');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, path.join(root, 'link.txt'));

    let nextBehavior: 'ok' | 'remote_off' | 'quota' = 'ok';
    const registered: PoRegisteredFile[] = [];
    const shareRegisteredFile = vi.fn(async (file: PoRegisteredFile) => {
      if (nextBehavior === 'remote_off') throw new Error(PO_SHARE_FILE_REMOTE_OFF_MESSAGE);
      if (nextBehavior === 'quota')
        throw new Error('This session already shares 16 files. Retry after a tool call finishes.');
      registered.push(file);
      const opened = await file.open();
      await opened.close();
      return {
        url: 'https://remote.test/share/abc123',
        fileName: file.fileName,
        mimeType: 'text/markdown',
        size: opened.size,
        expiresAt: 1_900_000_000_000,
        maxDownloads: 3,
        revoke: vi.fn(),
      };
    });

    const route = createArtifactApi(testPath, storage).start({
      scope: 'session',
      sessionId: 'session_1',
      environment,
      onNotice: vi.fn(),
      shareRegisteredFile,
    });

    const postShare = (body: unknown, headers: Record<string, string> = LOCAL_HEADERS) =>
      route.fetch(
        new Request('http://po.test/share', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        }) as never,
      );

    // Local owner succeeds with Cache-Control: no-store and no host path leaked
    const ok = await postShare({ path: 'notes.md' });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const payload = await ok.json();
    expect(payload).toEqual({
      url: 'https://remote.test/share/abc123',
      expiresAt: 1_900_000_000_000,
      maxDownloads: 3,
    });
    expect(JSON.stringify(payload)).not.toContain(home);

    // Remote owner succeeds; member, federated, and unstamped callers rejected
    expect((await postShare({ path: 'workflow/public.txt' }, REMOTE_OWNER_HEADERS)).status).toBe(200);
    expect((await postShare({ path: 'notes.md' }, REMOTE_MEMBER_HEADERS)).status).toBe(403);
    expect((await postShare({ path: 'notes.md' }, FEDERATED_HEADERS)).status).toBe(403);
    expect((await postShare({ path: 'notes.md' }, {})).status).toBe(403);

    // Symlink and private workflow file rejected before minting
    expect((await postShare({ path: 'link.txt' })).status).toBe(403);
    expect((await postShare({ path: 'workflow/private.txt' })).status).toBe(403);

    // Remote-off maps to sanitized 503 + remote_off code
    nextBehavior = 'remote_off';
    const offRes = await postShare({ path: 'notes.md' });
    expect(offRes.status).toBe(503);
    expect(await offRes.json()).toEqual({
      error: 'Turn on Remote Access on the host to create a link.',
      code: 'remote_off',
    });

    // Quota exceeded maps to sanitized 429 + quota_exceeded code
    nextBehavior = 'quota';
    const quotaRes = await postShare({ path: 'notes.md' });
    expect(quotaRes.status).toBe(429);
    expect(await quotaRes.json()).toEqual({
      error: 'This session already has too many active share links. Try again later.',
      code: 'quota_exceeded',
    });

    // openArtifactDownload enforces maxBytes (413)
    await expect(
      openArtifactDownload(testPath, root, 'notes.md', nodeArtifactFiles, undefined, 5),
    ).rejects.toMatchObject({
      status: 413,
    });
  });
});
