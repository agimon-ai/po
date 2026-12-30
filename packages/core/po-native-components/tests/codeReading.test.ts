/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  copy: vi.fn(),
  highlight: vi.fn(async (_text: string, _grammar: unknown, _signal: AbortSignal) => undefined),
}));
vi.mock('react-native', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return { View: Host, Text: Host, ScrollView: Host, Platform: { OS: 'ios', select: () => '' } };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('../src/components/CopyButton', () => ({
  CopyButton: (props: { text: string }) => {
    calls.copy(props.text);
    return null;
  },
}));
vi.mock('../src/components/ShowMore', () => ({
  ShowMore: ({ label, summary, onPress }: { label: string; summary?: string; onPress: () => void }) =>
    createElement('button', { onClick: onPress }, summary, label),
}));
vi.mock('@agimon-ai/po-web-components/text', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-web-components/text')>();
  return { ...actual, highlightToLines: calls.highlight };
});

import type { PresentedLine } from '@agimon-ai/po-web-components/text';

import { CodeBlock } from '../src/components/CodeBlock';
import { HashlineLines } from '../src/components/HashlineLines';
const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
async function press() {
  await act(async () => container.querySelector('button')!.click());
}

it('bounds actual code output while copy retains the entire original through reveals and replacement', async () => {
  const text = 'x'.repeat(2000);
  await act(async () => root.render(createElement(CodeBlock, { text })));
  expect(container.textContent).toContain('x'.repeat(640));
  expect(container.textContent).not.toContain('x'.repeat(641));
  expect(calls.copy).toHaveBeenLastCalledWith(text);
  await press();
  expect(container.textContent).toContain('x'.repeat(1280));
  await act(async () => root.render(createElement(CodeBlock, { text: text + ' tail' })));
  expect(container.textContent).toContain('1280 of');
  await act(async () => root.render(createElement(CodeBlock, { text: 'y'.repeat(3000) })));
  expect(container.textContent).toContain('640 of');
  expect(calls.copy).toHaveBeenLastCalledWith('y'.repeat(3000));
});

it('bounds code lines and preserves revealed pages when a streaming closing fence removes a trailing newline', async () => {
  const text = Array.from({ length: 40 }, (_, index) => `const item${index} = 1;`).join('\n');
  await act(async () => root.render(createElement(CodeBlock, { text: text + '\n' })));
  expect(container.textContent).not.toContain('const item12');
  await press();
  expect(container.textContent).toContain('const item23');
  await act(async () => root.render(createElement(CodeBlock, { text })));
  expect(container.textContent).toContain('const item23');
  await press();
  await press();
  expect(container.textContent).toBe(text);
});

it('mounts and highlights only the shown Hashline page, preserving long anchored content and resetting by path', async () => {
  const longLine = 'x'.repeat(2000);
  const lines: PresentedLine[] = Array.from({ length: 30 }, (_, index) => ({
    type: 'tagged',
    value: {
      line: index + 100,
      content: `const line${index} = ${index === 0 ? longLine : '1'};`,
      marker: index === 0 ? 'match' : undefined,
    },
  }));
  const render = async (input = lines, path = 'file.ts') => {
    await act(async () => root.render(createElement(HashlineLines, { lines: input, gutter: 2, path })));
  };
  await render();
  expect(container.textContent).toContain(longLine);
  // `>>` is agent-only; with no context rows the match renders plain.
  expect(container.textContent).not.toContain('>>');
  expect(container.textContent).toContain('100');
  expect(calls.highlight).toHaveBeenCalledTimes(1);
  expect(calls.highlight.mock.calls[0]![0]).toContain('line11');
  expect(calls.highlight.mock.calls[0]![0]).not.toContain('line12');
  expect(container.textContent).toContain('line11');
  expect(container.textContent).not.toContain('line12');
  await press();
  expect(container.textContent).toContain('line23');
  await render([...lines, { type: 'plain', text: 'last' }]);
  expect(container.textContent).toContain('line23');
  await press();
  expect(container.textContent).toContain('last');
  await render(lines, 'other.ts');
  expect(container.textContent).not.toContain('line12');
});

it('renders a hashline fence without its agent-only hashes and copies it clean', async () => {
  const text = [
    'Edited src/a.ts (2 ranges).',
    '@file src/a.ts#NEWTAG8',
    '[lines 4-7, was 4-5]',
    '4#abc|context line before',
    '5#def|const x = 2;',
    '[lines 20-21, was 18-20]',
    '20#mno|context before deletion',
  ].join('\n');
  await act(async () => root.render(createElement(CodeBlock, { text })));
  const shown = container.textContent ?? '';
  expect(shown).toContain('src/a.ts');
  expect(shown).toContain('4context line before');
  expect(shown).toContain('20context before deletion');
  for (const hash of ['#abc', '#mno', 'NEWTAG8']) expect(shown).not.toContain(hash);
  expect(calls.copy).toHaveBeenLastCalledWith(
    [
      'Edited src/a.ts (2 ranges).',
      'src/a.ts',
      '[lines 4-7, was 4-5]',
      'context line before',
      'const x = 2;',
      '[lines 20-21, was 18-20]',
      'context before deletion',
    ].join('\n'),
  );
});

it('pages a hashline fence by lines from its restored page', async () => {
  const text = Array.from({ length: 30 }, (_, index) => `${index + 1}#abc|row${index + 1}`).join('\n');
  await act(async () => root.render(createElement(CodeBlock, { text, initialPage: 2 })));
  expect(container.textContent).toContain('row24');
  expect(container.textContent).not.toContain('row25');
  await press();
  expect(container.textContent).toContain('row30');
});
