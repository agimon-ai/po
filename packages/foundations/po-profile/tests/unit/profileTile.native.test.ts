/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const avatarCalls = vi.hoisted(() => ({
  agentAvatar: vi.fn(),
  image: vi.fn(),
}));

vi.mock('react-native', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    View: Host,
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
      createElement('button', { onClick: onPress }, children),
    Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
    Image: (props: { source?: { uri?: string }; onError?: () => void }) => {
      avatarCalls.image(props);
      return createElement('img', { src: props.source?.uri });
    },
  };
});

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    hairlineWidth: 1,
    create: () =>
      new Proxy(
        {},
        {
          get: (_, key) => (key === 'faceCircle' ? () => ({}) : {}),
        },
      ),
  },
}));

vi.mock('@agimon-ai/po-core/native', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  AgentAvatar: (props: { name: string; seed?: string; image?: string; state?: string }) => {
    avatarCalls.agentAvatar(props);
    return createElement('div', { 'data-avatar': props.name, 'data-image': props.image ?? '' });
  },
  agentInitials: (name: string) =>
    name
      .split(/[-_.\s]+/u)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part.charAt(0).toUpperCase())
      .join(''),
  Badge: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Button: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
    createElement('button', { onClick: onPress }, children),
  ChevronRightIcon: () => null,
  Dot: () => null,
  EmptyState: () => null,
  fontOf: () => 'sans',
  LockIcon: () => null,
  UserIcon: () => null,
}));

import { ProfileFace, ProfileTileRows } from '../../src/extensions/(frontend)/_components/ProfileTileRows.native';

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

it('forwards profile.icon as image to AgentAvatar in ProfileTileRows', async () => {
  const icon = 'data:image/png;base64,AAAA';
  await act(async () =>
    root.render(
      createElement(ProfileTileRows, {
        profiles: [
          {
            name: 'ponytail',
            displayName: 'Ponytail',
            handle: '@ponytail',
            avatarTint: 'green',
            source: 'Personal',
            icon,
            activeState: 'running',
          } as never,
        ],
      }),
    ),
  );

  expect(avatarCalls.agentAvatar).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'Ponytail',
      seed: 'ponytail',
      image: icon,
      state: 'running',
    }),
  );
});

it('falls back to initials when ProfileFace image fails and retries on a new icon URI', async () => {
  const firstIcon = 'data:image/png;base64,AAAA';
  const nextIcon = 'data:image/png;base64,BBBB';

  await act(async () =>
    root.render(
      createElement(ProfileFace, {
        profile: {
          displayName: 'Ponytail',
          avatarTint: 'green',
          icon: firstIcon,
        },
      }),
    ),
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(firstIcon);

  const lastImage = avatarCalls.image.mock.lastCall?.[0] as { onError?: () => void };
  await act(async () => lastImage.onError?.());

  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toBe('P');

  await act(async () =>
    root.render(
      createElement(ProfileFace, {
        profile: {
          displayName: 'Ponytail',
          avatarTint: 'green',
          icon: nextIcon,
        },
      }),
    ),
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(nextIcon);
});

it('covers ProfileTileRows empty, loading, unavailable, default badge, and press handlers', async () => {
  const onOpen = vi.fn();
  const onOpenAll = vi.fn();

  await act(async () => root.render(createElement(ProfileTileRows, { profiles: undefined })));
  expect(container.textContent).toContain('Loading profiles');

  await act(async () => root.render(createElement(ProfileTileRows, { profiles: [], onOpenAll })));
  await act(async () => root.render(createElement(ProfileTileRows, { profiles: [], unavailable: true, onOpenAll })));
  expect(container.textContent).toContain('Some profiles');

  await act(async () =>
    root.render(
      createElement(ProfileTileRows, {
        profiles: [
          {
            name: 'ponytail',
            displayName: 'Ponytail',
            handle: '@ponytail',
            avatarTint: 'green',
            source: 'Personal',
            hostId: 'host-a',
            hostLabel: 'Work Mac',
            activeSummary: 'Active',
          } as never,
          {
            name: 'scout',
            displayName: 'Scout',
            handle: '@scout',
            avatarTint: 'blue',
            source: 'Personal',
          } as never,
        ],
        defaultName: 'ponytail',
        onOpen,
        onOpenAll,
      }),
    ),
  );

  const buttons = container.querySelectorAll('button');
  await act(async () => buttons[0]?.click());
  expect(onOpen).toHaveBeenCalledWith('ponytail', 'host-a');

  await act(async () =>
    root.render(
      createElement(ProfileFace, {
        size: 'strip',
        selected: true,
        profile: {
          displayName: 'Ponytail',
          avatarTint: 'green',
          activeState: 'running',
          readOnlyReason: 'managed',
        },
      }),
    ),
  );
  expect(container.textContent).toBe('P');
});
