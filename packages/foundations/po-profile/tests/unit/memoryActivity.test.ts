import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  memoryActivity,
  memorySummary,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/memoryActivity';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);

const call = (toolName: string, args: Record<string, unknown>, extra: { running?: boolean; isError?: boolean } = {}) =>
  memoryActivity({ toolName, args, running: false, isError: false, ...extra }, english);

describe('memory lines in the conversation', () => {
  it('says what was remembered, updated or forgotten', () => {
    expect(call('memory.write', { title: 'Prefers quiet UI', body: 'x' })).toEqual([
      'Remembered memory "Prefers quiet UI"',
    ]);
    expect(call('memory.write', { id: 'm1', title: 'Prefers quiet UI', body: 'x' })).toEqual([
      'Updated memory "Prefers quiet UI"',
    ]);
    expect(call('memory.forget', { id: 'm1', expectedRevision: 2 })).toEqual(['Forgot memory m1']);
    expect(memorySummary('memory.forget', { id: 'm1' }, english)).toBe('m1');
  });

  it('identifies user memory without changing persona wording', () => {
    expect(call('memory.write', { scope: 'user', person: 'u-0123456789ab', title: 'Tone' })).toEqual([
      'Remembered memory "Tone (user u-0123456789ab)"',
    ]);
    expect(memorySummary('memory.forget', { scope: 'user', person: 'u-0123456789ab', id: 'm1' }, english)).toBe(
      'm1 (user u-0123456789ab)',
    );
  });

  it('stays compact while running, on failure and when nothing is named', () => {
    expect(call('memory.write', { title: 't' }, { running: true })).toEqual([]);
    expect(call('memory.write', { title: 't' }, { isError: true })).toEqual([]);
    expect(call('memory.write', {})).toEqual([]);
  });
});
