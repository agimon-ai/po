/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  answers: {} as Record<string, unknown>,
  reads: [] as string[],
}));

vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
    createElement('button', { onClick: onPress }, children),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => new Proxy({}, { get: () => ({}) }) } }));
vi.mock('@agimon-ai/po-native-components', () => ({ fontOf: () => 'sans' }));
vi.mock('@agimon-ai/po-core/native', () => {
  const translate = (_key: string, fallback: string, values: Record<string, string> = {}) =>
    fallback.replace(/\{(\w+)\}/gu, (_, name: string) => values[name] ?? '');
  return {
    useT: () => translate,
    useLocale: () => 'en',
    ownComputerRuntimes: () => [{ hostId: 'staging' }, { hostId: 'dev' }],
    // A new transport on every call, as the app does.
    transportForHost: (hostId: string) => () => hostId,
    createApiClient: (_routes: unknown, { transport }: { transport: () => string }) => ({
      host: {
        metrics: async () => {
          fake.reads.push(transport());
          return { ok: true, data: fake.answers[transport()] };
        },
        usage: async () => ({ ok: true, data: { rows: [] } }),
      },
    }),
  };
});

import { MetricsDashboardTile } from '../../src/extensions/(frontend)/fill/_components/MetricsDashboardTile.native';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const openSettings = vi.fn();

const report = (storeId?: string) => ({
  generatedAt: '2026-01-02T03:04:05.000Z',
  totals: { totalTokens: 1_450_000_000, issueCount: 818 },
  ...(storeId === undefined ? {} : { storeId }),
});

async function render(primary = 'staging', devConnected = true): Promise<void> {
  const props = {
    sessionId: null,
    openSettings,
    dashboardApi: { key: primary, request: () => undefined },
    host: {
      connectedHosts: [
        { hostId: 'staging', label: 'Staging', connected: true },
        { hostId: 'dev', label: 'Dev', connected: devConnected },
      ],
    },
  };
  await act(async () => root.render(createElement(MetricsDashboardTile as never, props as never)));
}

const count = (text: string): number => (container.textContent ?? '').split(text).length - 1;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fake.answers = {};
  fake.reads = [];
  openSettings.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

it('shows one block for two hosts reading the same store, without reading again', async () => {
  fake.answers = { staging: report('store-a'), dev: report('store-a') };
  await render();
  expect(container.textContent).toContain('Staging, Dev');
  expect(count('1450.0M tokens')).toBe(1);
  expect(count('Open metrics')).toBe(1);
  expect(fake.reads).toHaveLength(2);
  expect(new Set(fake.reads)).toEqual(new Set(['staging', 'dev']));
});

it('keeps the settings action when the current host is not the first of its group', async () => {
  fake.answers = { staging: report('store-a'), dev: report('store-a') };
  await render('dev');
  expect(count('1450.0M tokens')).toBe(1);
  container.querySelector('button')?.click();
  expect(openSettings).toHaveBeenCalledWith('metrics');
});

it.each([
  ['different stores', 'store-a', 'store-b'],
  ['hosts too old to name a store', undefined, undefined],
])('keeps %s apart even when the numbers match', async (_name, staging, dev) => {
  fake.answers = { staging: report(staging), dev: report(dev) };
  await render();
  expect(container.textContent).not.toContain('Staging, Dev');
  expect(count('1450.0M tokens')).toBe(2);
});

it('groups hosts whose shared store is empty', async () => {
  const empty = { unavailable: 'no-data', detail: 'Nothing recorded.', storeId: 'store-a' };
  fake.answers = { staging: empty, dev: empty };
  await render();
  expect(count('Nothing recorded.')).toBe(1);
});

it('shows a grouped host on its own once it goes offline', async () => {
  fake.answers = { staging: report('store-a'), dev: report('store-a') };
  await render();
  await render('staging', false);
  expect(container.textContent).not.toContain('Staging, Dev');
  expect(count('Offline')).toBe(1);
  expect(count('1450.0M tokens')).toBe(1);
});
