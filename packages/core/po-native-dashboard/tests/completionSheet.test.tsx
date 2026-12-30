import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  active: true,
  value: undefined as unknown,
  effects: [] as Array<() => void | (() => void)>,
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: () => [
    hooks.value,
    (value: unknown) => {
      hooks.value = value;
    },
  ],
  useEffect: (effect: () => void | (() => void)) => hooks.effects.push(effect),
  useEffectEvent: (fn: unknown) => fn,
}));
vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Pressable: ({ children }: { children?: ReactNode }) => createElement('button', null, children),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components/surfaceActivity', () => ({ useSurfaceActivity: () => hooks.active }));
vi.mock('@agimon-ai/po-native-components', () => ({
  ChevronRightIcon: () => null,
  CloseIcon: () => null,
  fontOf: () => '',
  Input: () => null,
  Sheet: () => null,
  SheetContent: () => null,
  SparklesIcon: () => null,
  Spinner: () => null,
}));

import { fileLinkMentions, installSessionWebPlugins, resetWebPlugins } from '@agimon-ai/po-web-dashboard/core';

import { CompletionRows, useCompletionItems } from '../src/components/CompletionSheet';

beforeEach(() => {
  hooks.active = true;
  hooks.value = undefined;
  hooks.effects = [];
  vi.useFakeTimers();
  resetWebPlugins();
});
afterEach(() => {
  vi.useRealTimers();
  resetWebPlugins();
});

it('offers registered plugin references immediately, then workspace files, keeping the existing file limit', async () => {
  installSessionWebPlugins('s', [
    {
      id: 'files',
      session: {
        fileLinks: {
          subscribe: () => () => undefined,
          fingerprint: () => '',
          resolve: () => undefined,
          mentions: (_sessionId, query) =>
            [
              { path: 'artifact:brief.md', detail: 'Artifact' },
              { path: 'artifact:host/brief.md', detail: 'Artifacts' },
            ].filter((item) => item.path.includes(query)),
        },
      },
    },
  ]);
  const source = {
    commands: [],
    references: (query: string) => fileLinkMentions('s', query),
    searchFiles: vi.fn(async () => Array.from({ length: 30 }, (_, i) => `brief-${i}.md`)),
  };
  const immediate = useCompletionItems(source, 'file', 'brief')!;
  expect(immediate.map((item) => item.insert)).toEqual(['@artifact:brief.md ', '@artifact:host/brief.md ']);
  expect(renderToStaticMarkup(<CompletionRows items={immediate} onPick={vi.fn()} />)).toContain('Artifacts');
  const cleanup = hooks.effects.pop()!();
  await vi.advanceTimersByTimeAsync(150);
  expect(source.searchFiles).toHaveBeenCalledWith('brief');
  const loaded = useCompletionItems(source, 'file', 'brief')!;
  expect(loaded).toHaveLength(20);
  expect(loaded.slice(0, 2)).toEqual(immediate);
  expect(loaded[2].insert).toBe('@brief-0.md ');
  if (cleanup) cleanup();
});

it('does not offer stale workspace results for a new query and cancels disposed searches', async () => {
  const source = { commands: [], searchFiles: vi.fn(async () => ['old.md']) };
  expect(useCompletionItems(source, 'file', 'old')).toBeUndefined();
  const cleanup = hooks.effects.pop()!();
  if (cleanup) cleanup();
  await vi.advanceTimersByTimeAsync(150);
  expect(source.searchFiles).not.toHaveBeenCalled();
  expect(useCompletionItems(source, 'file', 'new')).toBeUndefined();
});

it('preserves command and skill completion without querying plugin references', () => {
  const source = {
    commands: [
      { name: 'help', description: 'Help' },
      { name: 'skill:review', description: 'Review' },
    ],
    searchFiles: vi.fn(),
    references: vi.fn(),
  };
  expect(useCompletionItems(source, 'command', 'he')?.[0].insert).toBe('/help ');
  expect(useCompletionItems(source, 'skill', 're')?.[0].insert).toBe('/skill:review ');
  expect(source.references).not.toHaveBeenCalled();
});

it('keeps all five mention groups separate, guards outsiders, and never inserts grants into private notes', () => {
  const askOnce = vi.fn();
  const pick = vi.fn();
  const source = {
    commands: [],
    directory: {
      pick,
      present: ['Priya'],
      members: ['Priya'],
      outside: ['Leo'],
      profiles: [{ name: 'Reviewer', askOnce }],
    },
    sessions: () => [{ id: 'a', name: 'Build notes', detail: 'Idle' }],
    references: () => [{ path: 'release.md' }],
    searchFiles: async () => [],
  };
  const items = useCompletionItems(source, 'file', '')!;
  expect(items.map((row) => row.group)).toEqual([
    'In this session',
    'Teammates (not in room)',
    'Profiles',
    'Sessions',
    'Files',
  ]);
  expect(items[0].detail).toBe('Here now');
  items[0].select?.();
  expect(pick).toHaveBeenCalledWith('Priya', '@Priya', false);
  expect(items[1].select).toBeUndefined();
  expect(items[1]).toMatchObject({
    disabled: true,
    insert: '',
    detail: "Can't see this session · Mentioning never grants access · No notification sent",
  });
  expect(items[2].askOnce).toBe(askOnce);
  expect(items[3].detail).toContain('Shares read access with the assistant');
  expect(items[3].insert).toMatch(/^@session:/);
  const privateItems = useCompletionItems({ ...source, peopleOnly: true }, 'file', '')!;
  privateItems[0].select?.();
  expect(pick).toHaveBeenLastCalledWith('Priya', '@Priya', true);
  expect(privateItems[2]).toMatchObject({ disabled: true, askOnce: undefined });
  expect(privateItems[3]).toMatchObject({ insert: 'Build notes ', detail: 'Text only · No access granted' });
});

it('finds an assistant by its own name or position while the reference keeps the session title', () => {
  const source = {
    commands: [],
    searchFiles: async () => [],
    sessions: () => [
      { id: 'mira', name: 'Pipeline review', detail: 'Idle', assistant: { name: 'Mira', role: 'Director of Sales' } },
      { id: 'notes', name: 'Release notes', detail: 'Idle' },
    ],
  };
  for (const query of ['mira', 'director'])
    expect(useCompletionItems(source, 'file', query)).toMatchObject([
      {
        label: 'Mira',
        insert: '@session:pipeline-review ',
        detail: expect.stringContaining('Director of Sales'),
      },
    ]);
});

it('does not schedule file searches while paused and resumes with the latest query', async () => {
  const source = { commands: [], searchFiles: vi.fn(async () => []) };
  hooks.active = false;
  useCompletionItems(source, 'file', 'hidden');
  hooks.effects.pop()!();
  expect(vi.getTimerCount()).toBe(0);
  hooks.active = true;
  useCompletionItems(source, 'file', 'latest');
  const cleanup = hooks.effects.pop()!();
  await vi.runAllTimersAsync();
  expect(source.searchFiles).toHaveBeenCalledExactlyOnceWith('latest');
  cleanup?.();
});
