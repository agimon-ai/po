import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createEditPresence, type PoEditPresence } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createSessionPresence as createSessionPresenceWithCrypto,
  observePresence as observePresenceWithCrypto,
  type SessionPresenceOptions,
} from '../src/services/editPresence';
import type { PresenceAgent } from '../src/services/editPresence/type';
import { createFileSystemPresenceFiles } from '../src/services/fileSystemPresenceFiles';

const platform = createNodePlatform();
const nativePath = platform.path;
const hostCrypto = platform.hostCrypto;
const defaultPresenceFiles = createFileSystemPresenceFiles(new NodeExecutionEnv({ cwd: process.cwd() }));
const createSessionPresence = (
  options: Omit<SessionPresenceOptions, 'hostCrypto' | 'files'> & { files?: SessionPresenceOptions['files'] },
) => createSessionPresenceWithCrypto({ files: defaultPresenceFiles, ...options, hostCrypto });
const observePresence = (
  filePath: Parameters<typeof observePresenceWithCrypto>[0],
  presence: Parameters<typeof observePresenceWithCrypto>[2],
  presenceAgent: Parameters<typeof observePresenceWithCrypto>[3],
  toolCall: Parameters<typeof observePresenceWithCrypto>[4],
  now?: Parameters<typeof observePresenceWithCrypto>[5],
  files?: Parameters<typeof observePresenceWithCrypto>[6],
  audit?: Parameters<typeof observePresenceWithCrypto>[7],
  seenNotices?: Parameters<typeof observePresenceWithCrypto>[8],
  onError?: Parameters<typeof observePresenceWithCrypto>[9],
) =>
  observePresenceWithCrypto(
    filePath,
    hostCrypto,
    presence,
    presenceAgent,
    toolCall,
    now,
    files ?? defaultPresenceFiles,
    audit,
    seenNotices,
    onError,
  );

const agent = (key: string, live = { value: true }): PresenceAgent => ({
  key,
  label: () => key,
  contact: key,
  isLive: () => live.value,
});
const call = (toolName: string, args: unknown, cwd: string, text = 'ok', isError = false) => ({
  toolName,
  args,
  content: [{ type: 'text' as const, text }],
  isError,
  cwd,
});
const note = (result: { type: string; text?: string }[] | undefined): string | undefined => result?.at(-1)?.text;

describe('observePresence', () => {
  let cwd: string;
  let ledger: PoEditPresence;

  beforeEach(async () => {
    ledger = createEditPresence();
    cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'presence-')));
    await fs.writeFile(path.join(cwd, 'f.ts'), 'one\n');
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('notes another live editor on read, never the caller itself', async () => {
    const a = agent('a');
    expect(await observePresence(nativePath, ledger, a, call('edit', { path: 'f.ts' }, cwd), 0)).toBeUndefined();
    expect(await observePresence(nativePath, ledger, a, call('read', { path: 'f.ts' }, cwd), 0)).toBeUndefined();
    expect(ledger.canCommunicate('a', 'b')).toBe(false);
    const result = await observePresence(
      nativePath,
      ledger,
      agent('b'),
      call('read', { path: 'f.ts' }, cwd),
      3 * 60_000,
    );
    expect(result?.[0]).toEqual({ type: 'text', text: 'ok' });
    expect(note(result)).toContain('- f.ts: a, 3m ago, file unchanged since their edit.');
    expect(ledger.canCommunicate('a', 'b')).toBe(true);
    expect(ledger.canCommunicate('b', 'a')).toBe(true);
    ledger.forget('b');
    expect(ledger.canCommunicate('a', 'b')).toBe(false);
  });

  it.each(['read', 'grep', 'edit', 'write'])('keeps %s overlap notices advisory', async (toolName) => {
    await observePresence(nativePath, ledger, agent('a'), call('edit', { path: 'f.ts' }, cwd), 0);
    const result = await observePresence(
      nativePath,
      ledger,
      agent('b'),
      call(toolName, { path: 'f.ts' }, cwd, 'f.ts:1: one'),
      0,
    );
    expect(note(result)).toContain('f.ts: a');
    expect(note(result)).toContain('Contact is optional');
    expect(note(result)).toContain('Preserve unrelated edits');
    expect(note(result)).not.toContain('tell the user');
    expect(note(result)).not.toContain('Coordinate before editing');
  });

  it('reports a change after the other edit and skips failed edits', async () => {
    await observePresence(nativePath, ledger, agent('a'), call('write', { path: 'f.ts' }, cwd), 0);
    await fs.writeFile(path.join(cwd, 'f.ts'), 'two\n');
    expect(
      note(await observePresence(nativePath, ledger, agent('b'), call('edit', { path: 'f.ts' }, cwd, 'bad', true), 0)),
    ).toContain('file changed since their edit');
    // b's failed edit was not recorded, so a sees nothing.
    expect(
      await observePresence(nativePath, ledger, agent('a'), call('read', { path: 'f.ts' }, cwd), 0),
    ).toBeUndefined();
  });

  it('does not connect read-only agents, unrelated files, or shell-only writes', async () => {
    await fs.writeFile(path.join(cwd, 'other.ts'), 'other\n');
    const a = agent('a');
    const b = agent('b');
    await observePresence(nativePath, ledger, a, call('read', { path: 'f.ts' }, cwd), 0);
    await observePresence(nativePath, ledger, b, call('read', { path: 'f.ts' }, cwd), 0);
    expect(ledger.canCommunicate('a', 'b')).toBe(false);
    await observePresence(nativePath, ledger, a, call('bash', { command: 'edit f.ts' }, cwd), 0);
    expect(ledger.canCommunicate('a', 'b')).toBe(false);
    ledger.clear();
    await observePresence(nativePath, ledger, a, call('write', { path: 'f.ts' }, cwd), 0);
    expect(await observePresence(nativePath, ledger, b, call('read', { path: 'other.ts' }, cwd), 0)).toBeUndefined();
    expect(ledger.canCommunicate('a', 'b')).toBe(false);
  });

  it('matches symlink aliases to the same edited file', async () => {
    await fs.symlink(path.join(cwd, 'f.ts'), path.join(cwd, 'alias.ts'));
    await observePresence(nativePath, ledger, agent('a'), call('edit', { path: 'f.ts' }, cwd), 0);
    const result = await observePresence(nativePath, ledger, agent('b'), call('read', { path: 'alias.ts' }, cwd), 0);
    expect(note(result)).toContain('alias.ts: a');
    expect(ledger.canCommunicate('a', 'b')).toBe(true);
  });

  it('drops dead agents', async () => {
    const live = { value: true };
    await observePresence(nativePath, ledger, agent('a', live), call('edit', { path: 'f.ts' }, cwd), 0);
    live.value = false;
    expect(
      await observePresence(nativePath, ledger, agent('b'), call('read', { path: 'f.ts' }, cwd), 0),
    ).toBeUndefined();
  });

  it('finds files in po-grep headers and Pi grep rows', async () => {
    await observePresence(nativePath, ledger, agent('a'), call('edit', { path: 'f.ts' }, cwd), 0);
    const b = agent('b');
    expect(
      note(await observePresence(nativePath, ledger, b, call('grep', {}, cwd, '@file f.ts#ABCDEFGH\n1#abc|one'), 0)),
    ).toContain('f.ts: a');
    expect(note(await observePresence(nativePath, ledger, b, call('grep', {}, cwd, 'f.ts:1: one'), 0))).toContain(
      'f.ts: a',
    );
    expect(
      note(await observePresence(nativePath, ledger, b, call('grep', { path: 'f.ts' }, cwd, 'f.ts:1: one'), 0)),
    ).toContain('f.ts: a');
  });

  it.each(['read', 'write', 'edit', 'grep'])('returns one conflict note for files.%s', async (name) => {
    const presence = createSessionPresence({
      path: nativePath,
      presence: ledger,
      sessionId: 's1',
      cwd,
      workflowStep: false,
      isLive: () => true,
      labelFor: () => undefined,
    });
    await observePresence(nativePath, ledger, agent('other'), call('edit', { path: 'f.ts' }, cwd));
    const result = await presence.operationAfter.handle(
      {
        operation: { kind: 'codemode', name: `files.${name}` },
        callId: name,
        args: [name === 'grep' ? {} : { path: 'f.ts' }],
        outcome: 'executed',
        result: { text: 'f.ts:1: one' },
      },
      { sessionId: 's1', cwd } as never,
    );
    expect(result).toEqual({ notes: [expect.stringContaining('- f.ts: other')] });
    presence.dispose();
  });

  it.each(['writeFile', 'appendFile', 'copyFile', 'rename'])(
    'observes fs.%s destinations without rewriting code-mode values',
    async (name) => {
      const presence = createSessionPresence({
        path: nativePath,
        presence: ledger,
        sessionId: 's1',
        cwd,
        workflowStep: false,
        isLive: () => true,
        labelFor: () => undefined,
      });
      await observePresence(nativePath, ledger, agent('other'), call('edit', { path: 'f.ts' }, cwd));
      const result = await presence.operationAfter.handle(
        {
          operation: { kind: 'codemode', name: `fs.${name}` },
          callId: 'fs',
          outcome: 'executed',
          args: ['copyFile', 'rename'].includes(name) ? ['not-the-destination.ts', 'f.ts'] : ['f.ts', 'text'],
          result: 7,
        },
        { sessionId: 's1', cwd } as never,
      );
      expect(result).toMatchObject({ notes: [expect.stringContaining('- f.ts: other')] });
      expect(result).not.toHaveProperty('result');
      expect(ledger.touch(path.join(cwd, 'f.ts'), agent('observer')).map((entry) => entry.agent.key)).toContain(
        'session:s1',
      );
      presence.dispose();
    },
  );

  it('wires the session hook and child runs, and forgets a disposed child', async () => {
    const presence = createSessionPresence({
      path: nativePath,
      presence: ledger,
      sessionId: 's1',
      cwd,
      workflowStep: false,
      isLive: () => true,
      labelFor: (runId) => (runId === 'r1' ? 'scout' : undefined),
    });
    const scope = {
      request: { runId: 'r1', parentSessionId: 's1', agent: 'explorer', cwd },
      signal: new AbortController().signal,
    };
    const child = presence.childHooks.bind(scope as never);
    const event = { toolName: 'edit', args: { path: 'f.ts' }, content: [{ type: 'text', text: 'ok' }], isError: false };
    expect(await child.afterTool(event as never, {} as never)).toBeUndefined();

    const hookEvent = {
      operation: { kind: 'tool', name: 'read' },
      outcome: 'executed',
      callId: 'c',
      args: [{ path: 'f.ts' }],
      result: { content: [{ type: 'text', text: 'ok' }], details: { kept: true } },
    };
    expect(
      await presence.operationAfter.handle(hookEvent as never, { sessionId: 'other', cwd } as never),
    ).toBeUndefined();
    const result = (await presence.operationAfter.handle(hookEvent as never, { sessionId: 's1', cwd } as never)) as {
      result: { content: { type: string; text?: string }[]; details: unknown };
    };
    expect(note(result.result.content)).toContain('- f.ts: scout (subagent of session s1)');
    expect(result.result.details).toEqual({ kept: true });

    await child.dispose();
    expect(await presence.operationAfter.handle(hookEvent as never, { sessionId: 's1', cwd } as never)).toBeUndefined();
    presence.dispose();
    expect(ledger.touch(path.join(cwd, 'f.ts'), agent('observer'))).toEqual([]);
  });
});
