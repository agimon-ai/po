import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  addReviewComment,
  clearReviewComments,
  gitReview,
  restoreQueuedReviewComments,
} from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewStore';

const KEY = 'po-git.review-comments:s1';

const comment = { path: '/repo/a.ts', relPath: 'a.ts', snippet: 'x', body: 'Rename' };

let storage: Map<string, string>;

beforeEach(() => {
  storage = new Map();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
  gitReview.reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  gitReview.reset();
});

const queued = (sessionId = 's1') => gitReview.select(gitReview.store.state, sessionId).comments;

it('brings the queue back after a reload and forgets it once emptied', () => {
  addReviewComment('s1', comment);
  expect(JSON.parse(storage.get(KEY)!)).toMatchObject([comment]);
  gitReview.reset();
  restoreQueuedReviewComments('s1');
  expect(queued()).toMatchObject([comment]);
  restoreQueuedReviewComments('s1');
  expect(queued()).toHaveLength(1);
  clearReviewComments('s1');
  expect(storage.has(KEY)).toBe(false);
  expect(queued('s2')).toEqual([]);
});

it('merges a dropped queue ahead of a comment written before the restore ran', () => {
  addReviewComment('s1', comment);
  gitReview.reset();
  addReviewComment('s1', { ...comment, body: 'Second' });
  expect(queued().map((item) => item.body)).toEqual(['Rename', 'Second']);
});

it('ignores corrupt storage and keeps the queue in memory when storage throws', () => {
  storage.set(KEY, '{not json');
  restoreQueuedReviewComments('s1');
  storage.set(KEY, JSON.stringify([{ id: 1 }, 'junk']));
  restoreQueuedReviewComments('s1');
  expect(queued()).toEqual([]);
  vi.stubGlobal('sessionStorage', {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('full');
    },
    removeItem: () => undefined,
  });
  addReviewComment('s1', comment);
  expect(queued()).toMatchObject([comment]);
});
