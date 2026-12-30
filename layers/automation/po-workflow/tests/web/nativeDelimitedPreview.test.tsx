/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    View: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-kind': 'view' }, children),
    ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-kind': 'scroll' }, children),
    Text: Host,
  };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  fontOf: () => '',
  Button: ({ children, disabled, onPress }: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) =>
    createElement('button', { disabled, onClick: onPress }, children),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/delimitedPreview', async (original) => {
  const actual =
    await original<typeof import('../../src/extensions/workspaces/sessions/(frontend)/_lib/delimitedPreview')>();
  return {
    ...actual,
    indexDelimited: vi.fn(actual.indexDelimited),
    readDelimitedWindow: vi.fn(actual.readDelimitedWindow),
  };
});

import { DelimitedArtifact } from '../../src/extensions/workspaces/sessions/(frontend)/_components/DelimitedArtifact.native';
import {
  indexDelimited,
  readDelimitedWindow,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/delimitedPreview';

let root: Root;
let container: HTMLDivElement;
const text = Array.from({ length: 43 }, (_, row) =>
  Array.from({ length: 19 }, (_, column) => `${row + 1}:${column + 1} Original value`).join(','),
).join('\n');
const render = async (source = text, delimiter: ',' | '\t' = ',') => {
  await act(async () => root.render(createElement(DelimitedArtifact, { text: source, delimiter })));
};
const click = async (label: string) => {
  const button = [...container.querySelectorAll('button')].find((button) => button.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
};
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => act(async () => root.unmount()));

it('mounts only20×8 source cells, expands axes independently and reaches all rows and columns', async () => {
  await render();
  expect(container.textContent).toContain('Rows 1–20 of 43 · Columns 1–8 of 19');
  expect(container.textContent).toContain('20:8 Original value');
  expect(container.textContent).not.toContain('21:1 Original value');
  expect(container.textContent).not.toContain('1:9 Original value');
  expect(readDelimitedWindow).toHaveBeenLastCalledWith(text, ',', expect.anything(), 20, 8);
  await click('Show 20 more rows');
  expect(container.textContent).toContain('Rows 1–40 of 43 · Columns 1–8 of 19');
  await click('Show 8 more columns');
  expect(container.textContent).toContain('Rows 1–40 of 43 · Columns 1–16 of 19');
  await click('Show 3 more rows');
  await click('Show 3 more columns');
  expect(container.textContent).toContain('43:19 Original value');
  expect([...container.querySelectorAll('button')].every((button) => button.disabled)).toBe(true);
  expect(indexDelimited).toHaveBeenCalledTimes(1);
});

it('keeps equal renders memoized and resets expansion for changed text or delimiter', async () => {
  await render();
  await render();
  expect(indexDelimited).toHaveBeenCalledTimes(1);
  expect(readDelimitedWindow).toHaveBeenCalledTimes(1);
  await click('Show 20 more rows');
  await click('Show 8 more columns');
  await render(text + '\nlast,record');
  expect(container.textContent).toContain('Rows 1–20 of 44 · Columns 1–8 of 19');
  await click('Show 20 more rows');
  await render(text + '\nlast,record', '\t');
  expect(container.textContent).toContain('Rows 1–20 of 44 · Columns 1–1 of 1');
  expect(indexDelimited).toHaveBeenCalledTimes(3);
});

it('disables both expansion controls for empty content', async () => {
  await render('');
  expect(container.textContent).toContain('Rows 0–0 of 0 · Columns 0–0 of 0');
  expect([...container.querySelectorAll('button')].every((button) => button.disabled)).toBe(true);
});
