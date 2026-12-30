/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Image: Object.assign(() => null, { resolveAssetSource: (uri: string) => ({ uri }) }),
  Text: ({ children }: { children: ReactNode }) => createElement('span', null, children),
  ScrollView: ({ children }: { children: ReactNode }) => children,
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  EmptyState: () => null,
  Button: ({ children, onPress }: { children: ReactNode; onPress: () => void }) =>
    createElement('button', { onClick: onPress }, children),
}));
vi.mock(
  '@agimon-ai/po-web-dashboard/core',
  async () => import('../../../core/po-web-dashboard/src/web/lib/starterPos'),
);
import { crewArt, crewFace } from '../src/app/crew';
import { FirstSessionWelcome } from '../src/screens/HostedOnboarding';

it('resolves all crew crops from aliases, prefers a custom image and falls back to Po', () => {
  for (const [alias, name] of Object.entries({
    po: 'po',
    'personal-po': 'moth',
    'dev-po': 'tuck',
    'marketing-po': 'pip',
    'sales-po': 'mira',
    unknown: 'po',
  })) {
    expect(crewArt(alias).body).toContain(name + '-body.png');
    expect(crewFace(alias)).toContain(name + '-face.png');
    expect(crewFace(alias, 'custom')).toBe('custom');
  }
});

it('inserts editable text, keeps the current draft or replaces it only on confirmation', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const client = 'react-dom/client';
  const { createRoot } = await import(client);
  const container = document.createElement('div');
  const root = createRoot(container);
  let draft = '';
  const onInsert = vi.fn((text: string) => {
    draft = text;
  });
  await act(async () => root.render(createElement(FirstSessionWelcome, { readDraft: () => draft, onInsert })));
  const press = async (label: string) =>
    act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((item) => item.textContent === label)!
        .click(),
    );
  try {
    await press('Plan a day trip by train');
    expect(draft).toBe('Plan a day trip by train');
    await press('Help me plan dinner');
    expect(onInsert).toHaveBeenCalledTimes(1);
    draft = 'My newer draft';
    await press('Keep writing');
    expect(draft).toBe('My newer draft');
    await press('Help me plan dinner');
    await press('Use example');
    expect(draft).toBe('Help me plan dinner');
  } finally {
    await act(async () => root.unmount());
  }
});
