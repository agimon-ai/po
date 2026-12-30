import { describe, expect, it } from 'vitest';

import {
  attentionNotification,
  notificationBody,
  promptTitle,
  settledNotification,
  shellTabTitle,
} from '../../src/services/notificationText';

const MAX_PROMPT_TITLE_LENGTH = 36;
const MAX_BODY_LENGTH = 240;

it.each([
  ['/repo/po///', 'po'],
  ['C:\\repo\\po\\', 'po'],
  ['C:/repo\\po/', 'po'],
  ['/', ''],
  ['C:\\', ''],
  ['\\\\host\\share\\', 'share'],
])('uses the portable basename of %s', (cwd, name) => {
  expect(shellTabTitle({ cwd })).toBe(`π - ${name}`);
  expect(settledNotification({ cwd }).title).toBe(`Po finished: ${name}`);
});

describe('promptTitle', () => {
  it('collapses the prompt onto one line', () => {
    expect(promptTitle('  Fix   the\nshell title  ')).toBe('Fix the shell title');
  });

  it('gives a blank prompt no title at all', () => {
    expect(promptTitle('   \n\t ')).toBeUndefined();
  });

  it('truncates a prompt too long for a tab', () => {
    const title = promptTitle('a'.repeat(MAX_PROMPT_TITLE_LENGTH * 2));

    expect(title).toBe(`${'a'.repeat(MAX_PROMPT_TITLE_LENGTH - 1)}…`);
    expect(title).toHaveLength(MAX_PROMPT_TITLE_LENGTH);
  });
});

describe('shellTabTitle', () => {
  it('names the repository when nothing else identifies the session', () => {
    expect(shellTabTitle({ cwd: '/repo/example' })).toBe('π - example');
  });

  it('prefers the session name the user chose over the first prompt', () => {
    expect(shellTabTitle({ cwd: '/repo/example', sessionName: 'loader-work', prompt: 'Fix the title' })).toBe(
      'π - loader-work - example',
    );
  });

  it('falls back to the first prompt for an unnamed session', () => {
    expect(shellTabTitle({ cwd: '/repo/example', prompt: 'Fix the title' })).toBe('π - Fix the title - example');
  });
});

describe('notificationBody', () => {
  it('collapses a multi-line body onto one line', () => {
    expect(notificationBody('Done.\n\n  Ready for review. ')).toBe('Done. Ready for review.');
  });

  it('truncates a body longer than a notification panel shows', () => {
    const body = notificationBody('b'.repeat(MAX_BODY_LENGTH * 2));

    expect(body).toHaveLength(MAX_BODY_LENGTH);
    expect(body.endsWith('…')).toBe(true);
  });
});

describe('notification messages', () => {
  it('labels an attention notification as needing the user', () => {
    expect(attentionNotification('Allow this operation once?')).toEqual({
      title: 'Po needs your input',
      subtitle: 'Approval or feedback required',
      body: 'Allow this operation once?',
    });
  });

  it('names a settled run by its repository when the session is unnamed', () => {
    const expected = {
      title: 'Po finished: example',
      subtitle: '',
      body: 'The agent finished its work and is waiting for you.',
    };
    expect(settledNotification({ cwd: '/repo/example' })).toEqual(expected);
    // The hub reports an unnamed session as an empty name, not undefined.
    expect(settledNotification({ cwd: '/repo/example', sessionName: '' })).toEqual(expected);
  });

  it('names a settled run by its session name when there is one', () => {
    expect(settledNotification({ cwd: '/repo/example', sessionName: 'loader-work' })).toMatchObject({
      title: 'Po finished: loader-work',
      subtitle: 'example',
    });
  });

  it('renders through a language pack translator, keeping the name variable', () => {
    const t = (key: string, _fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      `${key}${vars?.name === undefined ? '' : `:${vars.name}`}`;
    expect(settledNotification({ cwd: '/repo/example', sessionName: '{x}' }, t)).toEqual({
      title: 'notification.settled.title:{x}',
      subtitle: 'example',
      body: 'notification.settled.body',
    });
    expect(attentionNotification('Allow?', t)).toEqual({
      title: 'notification.attention.title',
      subtitle: 'notification.attention.subtitle',
      body: 'Allow?',
    });
  });

  it('never expands placeholders inside a session name', () => {
    expect(settledNotification({ cwd: '/repo/example', sessionName: '{name}' }).title).toBe('Po finished: {name}');
  });
});
