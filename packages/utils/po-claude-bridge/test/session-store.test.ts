import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Context } from '@earendil-works/pi-ai';
import { type AssistantRecord, getSessionPath, openSession, parseJsonlFile, Session } from 'cc-session-io';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { firstSessionDifference, SessionStore } from '../session-store.js';
import { nodeHost } from './node-host.js';

type Messages = Context['messages'];

const user = (text: string) => ({ role: 'user', content: text, timestamp: Date.now() }) as Messages[number];
const assistant = (text: string) =>
  ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    timestamp: Date.now(),
  }) as Messages[number];

let claudeDir: string;
let projectDir: string;
let prevConfigDir: string | undefined;

beforeEach(() => {
  claudeDir = mkdtempSync(join(tmpdir(), 'cb-claude-'));
  projectDir = mkdtempSync(join(tmpdir(), 'cb-project-'));
  prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  rmSync(claudeDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function completedSession(map?: Map<string, string>) {
  const store = new SessionStore(undefined, nodeHost);
  const model = 'claude-sonnet-5';
  const turn1 = [user('q1'), assistant('a1'), user('q2')] as Messages;
  const { sessionId } = store.sync(turn1, projectDir, map, model, 'owner-a');
  const native = openSession({ sessionId: sessionId!, projectPath: projectDir, claudeDir });
  native.addUserMessage('q2');
  native.addAssistantMessage([{ type: 'text', text: 'a2' }], { model });
  native.save();
  appendFileSync(native.jsonlPath, JSON.stringify({ type: 'sdk_metadata', value: 'keep unchanged' }) + '\n');
  store.commit(sessionId!, turn1.length, projectDir, 'owner-a');
  const own = { ...assistant('a2'), provider: 'claude-bridge', model, stopReason: 'stop' } as Messages[number];
  const next = [...turn1, own, user('steer'), assistant('steer response'), user('q3')] as Messages;
  return {
    store,
    model,
    next,
    sessionId: sessionId!,
    path: native.jsonlPath,
    before: readFileSync(native.jsonlPath, 'utf8'),
  };
}

describe('append-only replay', () => {
  test('preserves SDK bytes and appends only the missed closed tail', () => {
    const f = completedSession();
    expect(f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a')).toEqual({
      sessionId: f.sessionId,
      path: 'append',
    });
    const after = readFileSync(f.path, 'utf8');
    expect(after.startsWith(f.before)).toBe(true);
    expect(after.split('"text":"a2"').length - 1).toBe(1);
    expect(after).toContain('steer response');
    expect(f.store.current?.cursor).toBe(f.next.length - 1);
  });

  test('opaque cyclic metadata is not part of the model-visible prefix', () => {
    const f = completedSession();
    const metadata: Record<string, unknown> = {};
    metadata.self = metadata;
    Object.assign(f.next[0], { details: metadata });
    f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
    expect(readFileSync(f.path, 'utf8').startsWith(f.before)).toBe(true);
  });

  test('append write failure preserves the old file and forces a later rebuild', () => {
    const f = completedSession();
    const save = vi.spyOn(Session.prototype, 'save').mockImplementation(() => {
      throw new Error('fixture write failure');
    });
    try {
      expect(() => f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a')).toThrow('fixture write failure');
      expect(f.store.current?.needsRebuild).toBe(true);
      expect(readFileSync(f.path, 'utf8')).toBe(f.before);
    } finally {
      save.mockRestore();
    }
    f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
    expect(f.store.current?.needsRebuild).toBeUndefined();
    expect(readFileSync(f.path, 'utf8')).toContain('steer response');
  });

  test('changed prefix rebuilds rather than retaining stale content', () => {
    const f = completedSession();
    f.next[0] = user('changed q1');
    f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
    const after = readFileSync(f.path, 'utf8');
    expect(after.startsWith(f.before)).toBe(false);
    expect(after).toContain('changed q1');
    expect(after).not.toContain('sdk_metadata');
  });

  test.each(['model', 'mapping', 'rebuild', 'unknown cursor', 'unconfirmed response'])(
    '%s falls back to rebuild',
    (change) => {
      const map = new Map([['read', 'mcp__custom-tools__read']]);
      const f = completedSession(map);
      let model = f.model;
      if (change === 'model') model = 'claude-opus-5-5';
      if (change === 'mapping') map.set('read', 'OtherRead');
      if (change === 'rebuild') f.store.markRebuild();
      if (change === 'unknown cursor') f.store.advanceCursor(4);
      if (change === 'unconfirmed response')
        f.next[3] = { ...f.next[3], content: [{ type: 'text', text: 'different response' }] } as Messages[number];
      f.store.sync(f.next, projectDir, map, model, 'owner-a');
      expect(readFileSync(f.path, 'utf8').startsWith(f.before)).toBe(false);
    },
  );

  test('orphan results do not get appended without their earlier pairing', () => {
    const f = completedSession();
    f.next.splice(4, 2, {
      role: 'toolResult',
      toolCallId: 'orphan',
      content: 'orphan data',
      timestamp: 0,
    } as unknown as Messages[number]);
    f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
    expect(readFileSync(f.path, 'utf8').startsWith(f.before)).toBe(false);
  });

  test('history rebuild reports where the rebuilt session leaves the live file', () => {
    const f = completedSession();
    f.next[0] = user('q1 edited');
    expect(f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a').sessionId).toBe(f.sessionId);
    expect(f.store.lastSyncDiagnostics).toMatchObject({
      syncReason: 'history',
      firstChangedMessage: 0,
      liveDiffMessage: 0,
      liveDiffBlock: 0,
      liveDiffBlockType: 'text',
      liveDiffField: 'text',
    });
  });

  test('a strict prefix is reported as a count difference, not identical', () => {
    const live = parseJsonlFile(completedSession().path).filter((r) => r.type === 'user' || r.type === 'assistant');
    expect(firstSessionDifference(live, live)).toMatchObject({ liveDiffMessage: -1 });
    expect(firstSessionDifference(live, live.slice(0, -1))).toMatchObject({
      liveDiffField: 'count',
    });
  });
  test.each(['abort', 'owner', 'cwd'])('%s detaches or rotates without modifying old SDK bytes', (change) => {
    const f = completedSession();
    if (change === 'abort') f.store.markAborted();
    const result = f.store.sync(
      f.next,
      change === 'cwd' ? claudeDir : projectDir,
      undefined,
      f.model,
      change === 'owner' ? 'owner-b' : 'owner-a',
    );
    expect(result.sessionId).not.toBe(f.sessionId);
    expect(readFileSync(f.path, 'utf8')).toBe(f.before);
  });
});

describe('SessionStore.sync', () => {
  test('clean start (no prior messages) creates no session', () => {
    const store = new SessionStore(undefined, nodeHost);
    const result = store.sync([user('hi')] as Messages, projectDir);
    expect(result).toEqual({ sessionId: null, path: 'clean-start' });
    expect(store.current).toBeNull();
  });

  test('priors that convert to nothing start clean instead of resuming a missing session', () => {
    const store = new SessionStore(undefined, nodeHost);
    // pi's system prompt carried as a system-role message ahead of the first prompt.
    const messages = [
      { role: 'system', content: 'you are pi', timestamp: Date.now() },
      user('good day sir'),
    ] as unknown as Messages;
    const result = store.sync(messages, projectDir);
    expect(result).toEqual({ sessionId: null, path: 'empty-rebuild' });
    expect(store.current).toBeNull();
  });

  test('first sync with priors writes a session file and sets the cursor', () => {
    const store = new SessionStore(undefined, nodeHost);
    const messages = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId } = store.sync(messages, projectDir);
    expect(sessionId).toBeTruthy();
    expect(store.current?.cursor).toBe(2);

    const jsonlPath = getSessionPath(sessionId!, projectDir, claudeDir);
    expect(existsSync(jsonlPath)).toBe(true);
    const records = readFileSync(jsonlPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    expect(records.every((r) => r.sessionId === sessionId)).toBe(true);
  });

  test('reuses the session when no messages were missed', () => {
    const store = new SessionStore(undefined, nodeHost);
    const messages = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const first = store.sync(messages, projectDir);
    const second = store.sync(messages, projectDir);
    expect(second).toEqual({ sessionId: first.sessionId, path: 'reuse' });
    expect(first.path).toBe('rebuild');
  });

  test('rebuilds an unconfirmed SDK trailing assistant', () => {
    const store = new SessionStore(undefined, nodeHost);
    const turn1 = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId } = store.sync(turn1, projectDir);
    // Query completed: CC wrote the answer itself, cursor now covers turn1.
    store.commit(sessionId!, 3, projectDir);

    const turn2 = [
      user('q1'),
      assistant('a1'),
      user('q2'),
      { ...assistant('a2'), provider: 'claude-bridge' } as Messages[number],
      user('q3'),
    ] as Messages;
    const result = store.sync(turn2, projectDir);
    expect(result.sessionId).toBe(sessionId);
    expect(store.current?.cursor).toBe(4);
    // Reused, not rebuilt: CC wrote a2 itself, so the bridge did not.
    const jsonl = readFileSync(getSessionPath(sessionId!, projectDir, claudeDir), 'utf8');
    expect(jsonl).toContain(`"text":"a2"`);
  });

  test('reuses a response the CLI split across records sharing one message id', () => {
    const store = new SessionStore(undefined, nodeHost);
    const model = 'claude-sonnet-5';
    const turn1 = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId } = store.sync(turn1, projectDir, undefined, model);
    const native = openSession({ sessionId: sessionId!, projectPath: projectDir, claudeDir });
    native.addUserMessage('q2');
    native.addAssistantMessage([{ type: 'text', text: 'part 1' }], { model });
    native.addAssistantMessage([{ type: 'text', text: 'part 2' }], { model });
    const [first, second] = native.messages.slice(-2) as AssistantRecord[];
    second.message.id = first.message.id;
    native.save();
    store.commit(sessionId!, 3, projectDir);
    const before = readFileSync(native.jsonlPath, 'utf8');

    const own = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'part 1' },
        { type: 'text', text: 'part 2' },
      ],
      provider: 'claude-bridge',
      model,
      stopReason: 'toolUse',
      timestamp: Date.now(),
    } as Messages[number];
    expect(store.sync([...turn1, own, user('q3')] as Messages, projectDir, undefined, model)).toEqual({
      sessionId,
      path: 'reuse',
    });
    expect(readFileSync(native.jsonlPath, 'utf8')).toBe(before);
  });
  test('rebuilds when the single trailing assistant came from another provider', () => {
    const store = new SessionStore(undefined, nodeHost);
    const turn1 = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId } = store.sync(turn1, projectDir);
    store.commit(sessionId!, 3, projectDir);

    // Model swapped: another provider answered q2, so CC never saw that answer.
    const turn2 = [
      user('q1'),
      assistant('a1'),
      user('q2'),
      { ...assistant('gpt answer'), provider: 'openai' } as Messages[number],
      user('q3'),
    ] as Messages;
    const result = store.sync(turn2, projectDir);
    expect(result.sessionId).toBe(sessionId);
    const jsonl = readFileSync(getSessionPath(sessionId!, projectDir, claudeDir), 'utf8');
    expect(jsonl).toContain(`"text":"gpt answer"`);
  });

  test('shorter user-only context starts clean without stale shared state', () => {
    const store = new SessionStore(undefined, nodeHost);
    const messages = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId } = store.sync(messages, projectDir);
    store.commit(sessionId!, 3, projectDir);

    const shorter = [user('isolated')] as Messages;
    const result = store.sync(shorter, projectDir);
    expect(result).toEqual({ sessionId: null, path: 'clean-start' });
    expect(store.current).toBeNull();
  });

  test('missed messages rebuild the session keeping the same id', () => {
    const store = new SessionStore(undefined, nodeHost);
    const turn1 = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId } = store.sync(turn1, projectDir);

    const withMissed = [
      user('q1'),
      assistant('a1'),
      user('q2'),
      assistant('a2'),
      user('steer'),
      assistant('a3'),
      user('q3'),
    ] as Messages;
    const result = store.sync(withMissed, projectDir);
    expect(result.sessionId).toBe(sessionId);
    expect(store.current?.cursor).toBe(6);

    const jsonlPath = getSessionPath(sessionId!, projectDir, claudeDir);
    const lines = readFileSync(jsonlPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim());
    expect(lines.length).toBeGreaterThanOrEqual(6);
  });

  test('markRebuild forces a rebuild on the next sync with the same id', () => {
    const store = new SessionStore(undefined, nodeHost);
    const messages = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId } = store.sync(messages, projectDir);
    store.markRebuild();
    const result = store.sync(messages, projectDir);
    expect(result.sessionId).toBe(sessionId);
    expect(store.current?.needsRebuild).toBeUndefined();
  });

  test('markAborted rotates the session id on rebuild', () => {
    const store = new SessionStore(undefined, nodeHost);
    const messages = [user('q1'), assistant('a1'), user('q2')] as Messages;
    const { sessionId: originalId } = store.sync(messages, projectDir);
    store.markAborted();
    const result = store.sync(messages, projectDir);
    expect(result.sessionId).toBeTruthy();
    expect(result.sessionId).not.toBe(originalId);
  });
});

describe('SessionStore state transitions', () => {
  test('clear resets, commit replaces, advanceCursor moves forward', () => {
    const store = new SessionStore(undefined, nodeHost);
    store.commit('abc', 5, projectDir);
    expect(store.current).toEqual({ sessionId: 'abc', cursor: 5, cwd: projectDir });
    store.advanceCursor(9);
    expect(store.current?.cursor).toBe(9);
    store.clear();
    expect(store.current).toBeNull();
  });

  test('advanceCursor and marks are no-ops without a session', () => {
    const store = new SessionStore(undefined, nodeHost);
    store.advanceCursor(3);
    store.markRebuild();
    store.markAborted();
    expect(store.current).toBeNull();
  });
});

test('owner and cwd boundaries detach without deleting the previous file', () => {
  const store = new SessionStore(undefined, nodeHost);
  const messages = [user('one'), assistant('answer'), user('two')] as Messages;
  const first = store.sync(messages, projectDir, undefined, undefined, 'owner-a');
  const path = getSessionPath(first.sessionId!, projectDir, claudeDir);
  const original = readFileSync(path, 'utf8');
  expect(store.sync(messages, projectDir, undefined, undefined, 'owner-a').sessionId).toBe(first.sessionId);
  expect(store.sync(messages, projectDir, undefined, undefined, 'owner-b').sessionId).not.toBe(first.sessionId);
  expect(readFileSync(path, 'utf8')).toBe(original);
  const second = store.current!.sessionId;
  expect(store.sync(messages, claudeDir, undefined, undefined, 'owner-b').sessionId).not.toBe(second);
});

test('timestamp-only edits preserve the accepted prefix', () => {
  const f = completedSession();
  f.next[0] = { ...f.next[0], timestamp: 1 } as Messages[number];
  f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  expect(readFileSync(f.path, 'utf8').startsWith(f.before)).toBe(true);
});

test('repeated unchanged continuation aligns baseline with cursor', () => {
  const f = completedSession();
  f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  const before = readFileSync(f.path, 'utf8');
  f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  expect(readFileSync(f.path, 'utf8')).toBe(before);
});

test.each([true, false])('image content survives rebuild and append save/reopen (text=%s)', (withText) => {
  const image = {
    role: 'user',
    content: [
      ...(withText ? [{ type: 'text', text: 'see' }] : []),
      { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
    ],
    timestamp: 0,
  } as Messages[number];
  const store = new SessionStore(undefined, nodeHost);
  const result = store.sync([image, assistant('ok'), user('next')], projectDir);
  const session = openSession({ sessionId: result.sessionId!, projectPath: projectDir, claudeDir });
  expect(JSON.stringify(session.messages[0])).toContain('"type":"image"');
  expect(session.messages[0].message.content).toEqual([
    ...(withText ? [{ type: 'text' as const, text: 'see' }] : []),
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
  ]);
  const f = completedSession();
  f.next[4] = image;
  f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  const reopened = openSession({ sessionId: f.sessionId, projectPath: projectDir, claudeDir });
  expect(
    reopened.messages.find(
      (record) =>
        record.type === 'user' &&
        Array.isArray(record.message.content) &&
        record.message.content.some((block) => block.type === 'image'),
    )?.message.content,
  ).toEqual(session.messages[0].message.content);
  expect(readFileSync(f.path, 'utf8').startsWith(f.before)).toBe(true);
});

describe('bounded Claude session replay', () => {
  test.each(['reuse', 'append'] as const)('ignores malformed history outside the cap during %s', (mode) => {
    const f = completedSession();
    const prefix = '{broken\n' + 'x'.repeat(1024 * 1024) + '\n';
    writeFileSync(f.path, prefix + f.before);
    const messages = mode === 'reuse' ? [...f.next.slice(0, 4), user('next')] : f.next;
    const oldLast = f.before
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((record) => record.type === 'user' || record.type === 'assistant')
      .at(-1);
    expect(f.store.sync(messages, projectDir, undefined, f.model, 'owner-a').sessionId).toBe(f.sessionId);
    const after = readFileSync(f.path, 'utf8');
    expect(after.startsWith(prefix + f.before)).toBe(true);
    if (mode === 'reuse') expect(after).toBe(prefix + f.before);
    else {
      const appended = after
        .slice(prefix.length + f.before.length)
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(appended).toHaveLength(2);
      expect(appended[0].parentUuid).toBe(oldLast?.uuid);
      expect(appended[1].parentUuid).toBe(appended[0].uuid);
    }
  });
});

test.each(['torn', 'oversized', 'malformed', 'foreign'] as const)('%s newest assistant rebuilds safely', (kind) => {
  const f = completedSession();
  const records = f.before
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const newest = records.filter((record) => record.type === 'assistant').at(-1);
  if (kind === 'torn') writeFileSync(f.path, f.before.trimEnd());
  if (kind === 'malformed') appendFileSync(f.path, '{broken\n');
  if (kind === 'oversized') {
    newest.message.content = [{ type: 'text', text: 'x'.repeat(1024 * 1024) }];
    writeFileSync(f.path, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  }
  if (kind === 'foreign') {
    newest.sessionId = 'foreign-owner';
    writeFileSync(f.path, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  }
  f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  const after = readFileSync(f.path, 'utf8');
  expect(after).not.toContain('sdk_metadata');
  expect(after).toContain('steer response');
  expect(after).not.toContain('foreign-owner');
});

test('equal-length content mutated in place invalidates the accepted hashes', () => {
  const f = completedSession();
  Object.assign(f.next[0], { content: 'x1' });
  expect(f.store.matchesPrefix(f.next, undefined, f.model, projectDir, 'owner-a')).toBe(false);
  f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  expect(readFileSync(f.path, 'utf8')).toContain('x1');
  expect(readFileSync(f.path, 'utf8')).not.toContain('sdk_metadata');
});

test.each([false, true])('rebuild carries the matching live prefix verbatim (rotated=%s)', (rotated) => {
  const f = completedSession();
  const records = f.before
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const [q1, a1] = records.filter((record) => record.type === 'user' || record.type === 'assistant');
  // The CLI notes where an image came from; the bridge never writes this record itself.
  const meta = {
    ...q1,
    uuid: 'meta-uuid',
    parentUuid: q1.uuid,
    isMeta: true,
    message: { role: 'user', content: [{ type: 'text', text: '[Image: source: /tmp/shot.png]' }] },
  };
  a1.parentUuid = meta.uuid;
  records.splice(records.indexOf(a1), 0, meta);
  writeFileSync(f.path, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  if (rotated) f.store.markAborted();
  Object.assign(f.next[2], { content: 'x2' });
  const { sessionId } = f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  expect(sessionId === f.sessionId).toBe(!rotated);
  expect(f.store.lastSyncDiagnostics).toMatchObject({ liveCarriedMessages: 2, liveCarriedRecords: 3 });
  const rebuilt = parseJsonlFile(getSessionPath(sessionId!, projectDir, claudeDir));
  const strip = ({ uuid: _uuid, parentUuid: _parent, sessionId: _session, ...rest }: (typeof rebuilt)[number]) => rest;
  expect(rebuilt.slice(0, 3).map(strip)).toEqual([q1, meta, a1].map(strip));
  if (!rotated) expect(rebuilt.slice(0, 3)).toEqual([q1, meta, a1]);
  else expect(rebuilt.map((record) => record.uuid)).not.toContain(q1.uuid);
  expect(rebuilt.every((record) => record.sessionId === sessionId)).toBe(true);
  expect(rebuilt[3].parentUuid).toBe(rebuilt[2].uuid);
  const reopened = openSession({ sessionId: sessionId!, projectPath: projectDir, claudeDir });
  expect(reopened.messages.map((record) => JSON.stringify(record.message.content))).toContain(
    JSON.stringify([{ type: 'text', text: 'steer response' }]),
  );
});

test('tail append preserves the attachment parent and newest message metadata', () => {
  const f = completedSession();
  const records = f.before
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const newest = records.filter((record) => record.type === 'assistant').at(-1);
  newest.slug = 'newest-slug';
  newest.version = 'newest-version';
  newest.gitBranch = 'newest-branch';
  newest.cwd = projectDir;
  writeFileSync(f.path, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  const native = openSession({ sessionId: f.sessionId, projectPath: projectDir, claudeDir });
  const attachmentId = native.addAttachment({ type: 'file', content: 'keep' });
  native.save();
  const before = readFileSync(f.path, 'utf8');
  f.store.sync(f.next, projectDir, undefined, f.model, 'owner-a');
  const after = readFileSync(f.path, 'utf8');
  expect(after.startsWith(before)).toBe(true);
  const firstAppend = JSON.parse(after.slice(before.length).trim().split('\n')[0]);
  expect(firstAppend).toMatchObject({
    parentUuid: attachmentId,
    slug: 'newest-slug',
    version: 'newest-version',
    gitBranch: 'newest-branch',
    cwd: projectDir,
  });
});

test('sync hashes the transcript only once per call', () => {
  let hashPasses = 0;
  const messages = new Proxy([user('q')], {
    get(target, property, receiver) {
      if (property === 'map') hashPasses++;
      return Reflect.get(target, property, receiver);
    },
  });
  new SessionStore(undefined, nodeHost).sync(messages, projectDir);
  expect(hashPasses).toBe(1);
});
