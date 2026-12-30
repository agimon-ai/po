import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ArtifactAccessError } from '@agimon-ai/po-artifact/artifactFiles';
import {
  PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
  PO_PERSONAL_SPACE_CAPABILITIES,
  type PoSpaceCaller,
  type PoSpaceService,
  type PoSpaceSessionTarget,
} from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAuthorDocumentApi } from '../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorDocumentApi';
import * as nodeDoc from '../src/services/structuredDocuments/document';
import * as edgeDoc from '../src/services/structuredDocuments/document.edge';

const signal = new AbortController().signal;

let home: string;
let personal: string;
let annPersonal: string;
let bobPersonal: string;
let readonlyShared: string;
let workspaceDir: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-author-space-'));
  personal = path.join(home, 'personal');
  annPersonal = path.join(home, 'users', 'ann');
  bobPersonal = path.join(home, 'users', 'bob');
  readonlyShared = path.join(home, 'readonly-shared');
  workspaceDir = path.join(home, 'workspace');
  for (const dir of [personal, annPersonal, bobPersonal, readonlyShared, workspaceDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(path.join(workspaceDir, 'decoy.png'), 'workspace-decoy');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function makeFs() {
  return createNodePlatform({ homeDirectory: home }).env(home);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeTestSpaceService(): PoSpaceService {
  const rootFor = (caller: PoSpaceCaller, spaceId: string) => {
    if (spaceId === 'shared') {
      return {
        root: readonlyShared,
        info: {
          id: 'shared',
          label: 'Shared',
          kind: 'provider' as const,
          capabilities: PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
        },
      };
    }
    if (spaceId !== 'personal') return undefined;
    const sub = caller.principal?.subject;
    const root = sub === 'ann' ? annPersonal : sub === 'bob' ? bobPersonal : personal;
    return {
      root,
      info: {
        id: 'personal',
        label: 'Personal',
        kind: 'personal' as const,
        capabilities: PO_PERSONAL_SPACE_CAPABILITIES,
      },
    };
  };

  return {
    async resolveForSession(
      requester: PoSpaceCaller,
      spaceId: string,
      _filePath: string,
      target: PoSpaceSessionTarget,
    ) {
      const resolved = rootFor(requester, spaceId);
      if (!resolved) return undefined;
      if (resolved.info.kind === 'personal') {
        const reqSub = requester.principal?.subject;
        const starterSub = target.starter?.principal?.subject;
        if (reqSub !== starterSub)
          throw new ArtifactAccessError({ message: 'Session belongs to another person.', status: 403 });
        if (target.audience.visibility !== 'private' || target.audience.sharedWithOthers)
          throw new ArtifactAccessError({ message: 'Session audience is wider than Personal.', status: 403 });
      }
      return { location: { root: resolved.root }, info: resolved.info };
    },
    async writeFile(
      caller: PoSpaceCaller,
      id: string,
      filePath: string,
      content: Uint8Array,
      options: { expectedSha256?: string; createOnly?: boolean } | undefined,
    ) {
      const resolved = rootFor(caller, id);
      if (!resolved) throw new ArtifactAccessError({ message: 'Space unavailable.', status: 404 });
      if (!resolved.info.capabilities.writeFiles)
        throw new ArtifactAccessError({ message: 'Space is read-only.', status: 403 });
      const target = path.join(resolved.root, filePath);
      if (options?.expectedSha256) {
        if (!existsSync(target)) throw new ArtifactAccessError({ message: 'File no longer exists.', status: 404 });
        const currentHash = sha256(readFileSync(target));
        if (currentHash !== options.expectedSha256)
          throw new ArtifactAccessError({ message: 'File changed.', status: 409 });
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
      const hash = sha256(content);
      return { path: filePath, size: content.byteLength, modifiedAt: Date.now(), sha256: hash, etag: `"${hash}"` };
    },
  } as unknown as PoSpaceService;
}

describe('po-author Space-backed authoring (Node + Edge parity, security, Markdown containment)', () => {
  it('resolves and reads space:<id>/<path> on BOTH Node and Edge even when cwd is absent (General session)', async () => {
    const fs = makeFs();
    const space = makeTestSpaceService();
    writeFileSync(path.join(personal, 'draft.md'), '# Hello Space');

    const spaceContext = {
      path,
      space,
      requester: {},
      sessionTarget: {
        sessionId: 'gen-1',
        starter: {},
        audience: { visibility: 'private' as const, sharedWithOthers: false },
      },
      signal,
    };

    const nodeSource = await nodeDoc.resolveDocument(
      undefined,
      'space:personal/draft.md',
      'gen-1',
      {},
      fs,
      spaceContext,
    );
    expect(nodeSource.kind).toBe('space');
    const nodeBytes = await nodeDoc.readSource(nodeSource, undefined, fs);
    expect(new TextDecoder().decode(nodeBytes)).toBe('# Hello Space');

    const edgeSource = await edgeDoc.resolveDocument(
      undefined,
      'space:personal/draft.md',
      'gen-1',
      {},
      fs,
      spaceContext,
    );
    expect(edgeSource.kind).toBe('space');
    const edgeBytes = await edgeDoc.readSource(edgeSource, undefined, fs);
    expect(new TextDecoder().decode(edgeBytes)).toBe('# Hello Space');

    // Traversal or unknown space never falls back to workspace
    await expect(
      nodeDoc.resolveDocument(workspaceDir, 'space:personal/../workspace/decoy.png', 'gen-1', {}, fs, spaceContext),
    ).rejects.toThrow(/traversal/u);
    await expect(
      edgeDoc.resolveDocument(workspaceDir, 'space:missing/decoy.png', 'gen-1', {}, fs, spaceContext),
    ).rejects.toThrow(/unavailable/u);
  });

  it('round-trips text and CSV edits back to Space, enforces 409 on stale digest, and refuses widened audience or read-only spaces', async () => {
    const fs = makeFs();
    const space = makeTestSpaceService();
    writeFileSync(path.join(readonlyShared, 'shared.md'), 'shared-read-only');
    writeFileSync(path.join(personal, 'notes.md'), 'initial');
    writeFileSync(path.join(personal, 'budget.csv'), 'item,amount\nCoffee,5\n');

    let audienceWidened = false;
    const app = createAuthorDocumentApi({
      path,
      // Intentionally omit cwd to prove General sessions author Space files cleanly.
      sessionId: 'sess-1',
      fileSystem: fs,
      space,
      resolveSessionTarget: (): PoSpaceSessionTarget => ({
        sessionId: 'sess-1',
        starter: {},
        audience: { visibility: audienceWidened ? 'team' : 'private', sharedWithOthers: audienceWidened },
      }),
    });

    // 1. Read + save text file back to Space
    const getRes = await app.request('/file?path=space%3Apersonal%2Fnotes.md');
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe('initial');
    const sha1 = getRes.headers.get('X-File-SHA256')!;
    expect(sha1).toMatch(/^[a-f0-9]{64}$/u);

    // Stale digest returns 409
    const staleRes = await app.request('/file?path=space%3Apersonal%2Fnotes.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': '0'.repeat(64) },
      body: 'stale-write',
    });
    expect(staleRes.status, await staleRes.clone().text()).toBe(409);

    // Valid conditional write updates Space in place
    const saveRes = await app.request('/file?path=space%3Apersonal%2Fnotes.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': sha1 },
      body: 'updated-in-author',
    });
    expect(saveRes.status).toBe(204);
    expect(readFileSync(path.join(personal, 'notes.md'), 'utf8')).toBe('updated-in-author');

    // 2. Structured CSV open works on Space path
    const openCsv = await app.request('/documents/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'space:personal/budget.csv', format: 'csv' }),
    });
    expect(openCsv.status).toBe(200);
    const parsedCsv = (await openCsv.json()) as { fragments: { id: string; text: string }[] };
    expect(parsedCsv.fragments.length).toBeGreaterThan(0);

    // 3. Read-only provider space refuses PUT with 403
    const roGet = await app.request('/file?path=space%3Ashared%2Fshared.md');
    expect(roGet.status).toBe(200);
    const roSha = roGet.headers.get('X-File-SHA256')!;
    const roPut = await app.request('/file?path=space%3Ashared%2Fshared.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': roSha },
      body: 'cannot-write',
    });
    expect(roPut.status).toBe(403);

    // 4. Audience widening after open refuses subsequent read and save with 403
    audienceWidened = true;
    const widenedGet = await app.request('/file?path=space%3Apersonal%2Fnotes.md');
    expect(widenedGet.status).toBe(403);
    const widenedPut = await app.request('/file?path=space%3Apersonal%2Fnotes.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': saveRes.headers.get('X-File-SHA256')! },
      body: 'should-not-commit',
    });
    expect(widenedPut.status).toBe(403);
    expect(readFileSync(path.join(personal, 'notes.md'), 'utf8')).toBe('updated-in-author');
  });

  it('isolates two principals opening identically named Personal files in Author', async () => {
    const fs = makeFs();
    const space = makeTestSpaceService();
    const ann: PoSpaceCaller = { principal: { issuer: 'https://id', subject: 'ann' }, org: 'acme' };
    writeFileSync(path.join(annPersonal, 'same.md'), 'ann-secret');
    writeFileSync(path.join(bobPersonal, 'same.md'), 'bob-secret');

    const annApp = createAuthorDocumentApi({
      path,
      sessionId: 'ann-sess',
      fileSystem: fs,
      space,
      resolveSessionTarget: () => ({
        sessionId: 'ann-sess',
        starter: ann,
        audience: { visibility: 'private', sharedWithOthers: false, org: 'acme' },
      }),
    });
    const stamped = (subject: string) => ({
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'dev',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-federation': JSON.stringify({
        principal: { issuer: 'https://id', subject },
        org: 'acme',
        device: { keyId: 'k1' },
      }),
    });

    const annRead = await annApp.request('/file?path=space%3Apersonal%2Fsame.md', { headers: stamped('ann') });
    expect(annRead.status).toBe(200);
    expect(await annRead.text()).toBe('ann-secret');

    const bobReadInAnnSession = await annApp.request('/file?path=space%3Apersonal%2Fsame.md', {
      headers: stamped('bob'),
    });
    expect(bobReadInAnnSession.status).toBe(403);
  });
});
