import { describe, expect, it } from 'vitest';

import {
  HOME_ENTITY_LIMIT,
  parseHomeContribution,
  parseHomeEntity,
  parseHomeProjection,
  parseHomeSnapshot,
} from '../src/schemas/home';

const entity = {
  id: 'run-a',
  kind: 'failure',
  title: 'Build failed',
  updatedAt: '2026-01-01T00:00:00Z',
  sessionId: 'session-a',
};

describe('Home wire boundaries', () => {
  it('accepts only versioned bounded contribution declarations', () => {
    expect(parseHomeContribution({ version: 1, source: 'task_graph', label: 'Tasks' })).not.toBeNull();
    expect(parseHomeContribution({ version: 2, source: 'task_graph', label: 'Tasks' })).toBeNull();
    expect(parseHomeContribution({ version: 1, source: '', label: 'Tasks' })).toBeNull();
  });

  it('preserves the render-time label without changing the source', () => {
    const translateLabel = (t: (key: string, fallback: string) => string) => t('task.activityGroup.label', 'Tasks');
    const data = { version: 1, source: 'task_graph', label: 'Tasks', translateLabel };
    expect(parseHomeContribution(data)).toEqual(data);
    expect(parseHomeContribution({ ...data, translateLabel: '任务' })).toBeNull();
  });
  it('rejects malformed records instead of silently reporting zero failures', () => {
    expect(parseHomeEntity(entity)).not.toBeNull();
    expect(parseHomeProjection({ coverage: 'ready', entities: [{ ...entity, kind: 'stalled' }] })).toBeNull();
    expect(parseHomeEntity({ ...entity, title: 'x'.repeat(161) })).toBeNull();
    expect(parseHomeEntity({ ...entity, updatedAt: 'invalid' })).toBeNull();
    expect(parseHomeEntity({ ...entity, relatedSessionIds: [''] })).toBeNull();
    expect(parseHomeProjection({ coverage: 'unavailable', entities: [entity] })).toBeNull();
    expect(parseHomeProjection({ coverage: 'ready', entities: Array(HOME_ENTITY_LIMIT + 1).fill(entity) })).toBeNull();
  });

  it('bounds response pages and validates all counters', () => {
    const value = {
      version: 1,
      observedAt: entity.updatedAt,
      sources: [],
      items: [{ ...entity, source: 'runs' }],
      total: 1,
      counts: { decision: 0, failure: 1, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
    };
    expect(parseHomeSnapshot(value)).not.toBeNull();
    expect(parseHomeSnapshot({ ...value, items: Array(51).fill(value.items[0]) })).toBeNull();
    expect(parseHomeSnapshot({ ...value, counts: { ...value.counts, failure: -1 } })).toBeNull();
    expect(parseHomeSnapshot({ ...value, nextOffset: 0 })).toBeNull();
  });

  it('keeps an optional bounded recent list of working and finished items only', () => {
    const value = {
      version: 1,
      observedAt: entity.updatedAt,
      sources: [],
      items: [],
      total: 0,
      counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 1 },
    };
    const done = { ...entity, kind: 'completed', source: 'runs', workspaceId: 'w' };
    expect(parseHomeSnapshot(value)?.recent).toBeUndefined();
    expect(parseHomeSnapshot({ ...value, recent: [done] })?.recent).toEqual([done]);
    expect(parseHomeSnapshot({ ...value, recent: [{ ...done, kind: 'failure' }] })).toBeNull();
    expect(parseHomeSnapshot({ ...value, recent: [{ ...done, source: '' }] })).toBeNull();
    expect(parseHomeSnapshot({ ...value, recent: Array(21).fill(done) })).toBeNull();
  });
});
