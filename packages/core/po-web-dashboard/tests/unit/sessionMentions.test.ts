import { describe, expect, it } from 'vitest';

import { parseFileMentions } from '../../src/web/lib/fileMentions';
import {
  type MentionableSession,
  resolveSessionReference,
  sessionCompletions,
} from '../../src/web/lib/sessionMentions';
import { mentionableSessions } from '../../src/web/stores/sessionsStore';

const HOST = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('mentionable sessions', () => {
  it('offers the sender computer sessions by local id, naming real workspaces only', () => {
    const summary = (id: string, name: string, workspaceId?: string) => ({
      summary: { id, name, phase: 'idle', attach: 'attached', ...(workspaceId ? { workspaceId } : {}) },
      attach: 'attached',
    });
    const state = {
      order: [`${HOST}/me`, `${HOST}/a`, `${HOST}/b`, `${OTHER}/c`],
      byId: {
        [`${HOST}/me`]: summary('me', 'Me'),
        [`${HOST}/a`]: summary('a', 'Docs', `${HOST}/w`),
        [`${HOST}/b`]: summary('b', 'Chat', `${HOST}/home`),
        [`${OTHER}/c`]: summary('c', 'Elsewhere'),
      },
    } as never;
    const workspaces = {
      [`${HOST}/w`]: { id: `${HOST}/w`, root: '/repo/po', name: 'po' },
      [`${HOST}/home`]: { id: `${HOST}/home`, root: '/home', kind: 'session' },
    } as never;
    expect(
      mentionableSessions(state, workspaces, `${HOST}/me`, 0).map(({ id, name, workspace }) => ({
        id,
        name,
        workspace,
      })),
    ).toEqual([
      { id: 'a', name: 'Docs', workspace: 'po' },
      { id: 'b', name: 'Chat', workspace: undefined },
    ]);
    // A single-host page keeps unqualified ids: they are all this computer's sessions.
    const local = { order: ['s1', 's2'], byId: { s1: summary('s1', 'One'), s2: summary('s2', 'Two') } } as never;
    expect(mentionableSessions(local, {}, 's1', 0).map(({ id }) => id)).toEqual(['s2']);
  });
});

const sessions: MentionableSession[] = [
  { id: 'a1000000', name: 'git', detail: 'running', workspace: 'po', workspaceId: 'h/w1' },
  { id: 'b2000000', name: 'Release notes', detail: 'idle' },
  { id: 'c3000000-aaaa', name: 'Review', detail: 'idle', workspace: 'po', workspaceId: 'h/w1' },
  { id: 'd4000000-bbbb', name: 'review', detail: 'idle', workspace: 'docs', workspaceId: 'h/w2' },
  { id: 'e5000000-cccc', name: 'Jira ticket', detail: 'idle', workspace: 'po', workspaceId: 'h/w1' },
  { id: 'e5100000-dddd', name: 'Jira ticket', detail: 'stopped', workspace: 'po', workspaceId: 'h/w1' },
  { id: 'f6000000', name: '  ', detail: 'idle' },
];

describe('session mentions', () => {
  it('resolves a reference by id, a unique slug, or a readable slug with an id prefix', () => {
    expect(resolveSessionReference('session:release-notes', sessions)?.id).toBe('b2000000');
    expect(resolveSessionReference('session:d4000000-bbbb', sessions)?.id).toBe('d4000000-bbbb');
    expect(resolveSessionReference('session:review-c30000', sessions)?.id).toBe('c3000000-aaaa');
    expect(resolveSessionReference('session:review', sessions)).toBeUndefined();
    expect(resolveSessionReference('artifact:git', sessions)).toBeUndefined();
  });

  it('leads each suggestion with the name and inserts a readable token', () => {
    expect(sessionCompletions(sessions, 'session:g').map((item) => item.insert)).toEqual(['@session:git ']);
    expect(sessionCompletions(sessions, 'notes')[0]).toEqual({
      insert: '@session:release-notes ',
      label: 'Release notes',
      detail: 'Session · idle',
    });
    expect(
      sessionCompletions(sessions, 'review').map(({ insert, label, detail }) => ({ insert, label, detail })),
    ).toEqual([
      { insert: '@session:review-c30000 ', label: 'Review', detail: 'Session · po · idle' },
      { insert: '@session:review-d40000 ', label: 'review', detail: 'Session · docs · idle' },
    ]);
    expect(sessionCompletions(sessions, 'src/')).toEqual([]);
  });

  it('adds a short id only for sessions that share both name and workspace', () => {
    expect(sessionCompletions(sessions, 'jira').map(({ insert, detail }) => ({ insert, detail }))).toEqual([
      { insert: '@session:jira-ticket-e50000 ', detail: 'Session · po · idle · #e50000' },
      { insert: '@session:jira-ticket-e51000 ', detail: 'Session · po · stopped · #e51000' },
    ]);
  });

  it('calls a session with no name Untitled and mentions it by id', () => {
    expect(sessionCompletions(sessions, 'untitled')).toEqual([
      { insert: '@session:f6000000 ', label: 'Untitled', detail: 'Session · idle' },
    ]);
  });

  it('keeps session mentions out of the file previews', () => {
    expect(parseFileMentions('Tell @session:git about @notes.md.').map((mention) => mention.path)).toEqual([
      'notes.md',
    ]);
  });
});
