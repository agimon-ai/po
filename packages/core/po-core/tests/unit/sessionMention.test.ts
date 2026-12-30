import { describe, expect, it } from 'vitest';

import { resolveSessionMention, sessionMentionSlug, sessionMentionToken } from '../../src/schemas/hubChannel';

const jiraA = { id: 'd2aa02f1-0000-4000-8000-000000000001', name: 'Jira ticket' };
const jiraB = { id: '7c41e9b0-0000-4000-8000-000000000002', name: 'Jira ticket' };
const notes = { id: 'a1b2c3d4-0000-4000-8000-000000000003', name: 'Release notes' };

describe('session mention tokens', () => {
  it('slugs names to lowercase ASCII words', () => {
    expect(sessionMentionSlug(' Café Notes! ')).toBe('cafe-notes');
    expect(sessionMentionSlug('日本語')).toBe('');
  });

  it('resolves an exact id, a unique slug and a slug with an id prefix', () => {
    const all = [jiraA, jiraB, notes];
    expect(resolveSessionMention(jiraB.id, all)).toBe(jiraB.id);
    expect(resolveSessionMention('release-notes', all)).toBe(notes.id);
    expect(resolveSessionMention('jira-ticket', all)).toBeUndefined();
    expect(resolveSessionMention('jira-ticket-d2aa02', all)).toBe(jiraA.id);
    expect(resolveSessionMention('jira-ticket-7c41e9b0', all)).toBe(jiraB.id);
    // Five id characters are too few, and a prefix of the wrong session's slug names nobody.
    expect(resolveSessionMention('jira-ticket-d2aa0', all)).toBeUndefined();
    expect(resolveSessionMention('release-notes-d2aa02', all)).toBeUndefined();
  });

  it('gives a unique slug, else a slug with the shortest unique id prefix', () => {
    const all = [jiraA, jiraB, notes];
    expect(sessionMentionToken(notes, all)).toBe('release-notes');
    expect(sessionMentionToken(jiraA, all)).toBe('jira-ticket-d2aa02');
    expect(sessionMentionToken(jiraB, all)).toBe('jira-ticket-7c41e9');
    for (const session of all) expect(resolveSessionMention(sessionMentionToken(session, all), all)).toBe(session.id);
  });

  it('grows the prefix past a shared one and past a session literally named like the token', () => {
    const twinA = { id: 'abcdef01-1', name: 'Review' };
    const twinB = { id: 'abcdef02-2', name: 'Review' };
    const literal = { id: 'ffff0000', name: 'Jira ticket d2aa02' };
    const all = [twinA, twinB, jiraA, jiraB, literal];
    expect(sessionMentionToken(twinA, all)).toBe('review-abcdef01');
    expect(sessionMentionToken(jiraA, all)).toBe('jira-ticket-d2aa02f');
    expect(resolveSessionMention('jira-ticket-d2aa02', all)).toBe(literal.id);
    for (const session of all) expect(resolveSessionMention(sessionMentionToken(session, all), all)).toBe(session.id);
  });

  it('falls back to the id for a name without ASCII letters', () => {
    const japanese = { id: 'beef1234', name: '日本語' };
    expect(sessionMentionToken(japanese, [japanese, notes])).toBe('beef1234');
  });
});
