/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, Fragment, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

interface FieldProps {
  onChangeText: (value: string) => void;
}
interface PickerProps {
  value: string;
  options: { value: string; label: string; detail?: string }[];
  searchPlaceholder?: string;
  onValueChange: (value: string) => void;
}
interface ButtonProps {
  children?: ReactNode;
  accessibilityLabel?: string;
  onPress?: () => void;
}
interface ListProps {
  sections: { id: string; data: { name: string }[] }[];
  renderSectionHeader: (input: { section: unknown }) => ReactNode;
  renderSectionFooter: (input: { section: unknown }) => ReactNode;
  renderItem: (input: { item: unknown; index: number; section: unknown }) => ReactNode;
  ListEmptyComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
}

const seen = vi.hoisted(() => ({
  field: undefined as FieldProps | undefined,
  picker: undefined as PickerProps | undefined,
}));

vi.mock('react-native', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    View: Host,
    Text: Host,
    Pressable: ({ children, onPress }: ButtonProps) => createElement('button', { onClick: onPress }, children),
    SectionList: (props: ListProps) =>
      createElement(
        'div',
        null,
        props.sections.map((section) =>
          createElement(
            Fragment,
            { key: section.id },
            props.renderSectionHeader({ section }),
            section.data.map((item, index) =>
              createElement(Fragment, { key: item.name }, props.renderItem({ item, index, section })),
            ),
            props.renderSectionFooter({ section }),
          ),
        ),
        props.sections.length === 0 ? props.ListEmptyComponent : null,
        props.ListFooterComponent,
      ),
  };
});

vi.mock('react-native-unistyles', () => ({
  StyleSheet: { hairlineWidth: 1, create: () => new Proxy({}, { get: () => ({}) }) },
}));

vi.mock('@agimon-ai/po-core/native', () => ({
  useLocale: () => 'en',
  useT:
    () =>
    (_key: string, fallback: string, values: Record<string, string> = {}) =>
      fallback.replace(/\{(\w+)\}/gu, (_, name: string) => values[name] ?? ''),
}));

vi.mock('@agimon-ai/po-native-components', () => {
  const button = ({ children, accessibilityLabel, onPress }: ButtonProps) =>
    createElement('button', { 'aria-label': accessibilityLabel, onClick: onPress }, children);
  return {
    AgentAvatar: () => null,
    Badge: ({ children }: ButtonProps) => createElement('span', null, children),
    Button: button,
    ChevronRightIcon: () => null,
    EmptyState: ({ title, secondaryAction }: { title: string; secondaryAction: { label: string; onAction(): void } }) =>
      createElement(
        'div',
        null,
        title,
        button({ children: secondaryAction.label, accessibilityLabel: 'clear', onPress: secondaryAction.onAction }),
      ),
    fontOf: () => 'sans',
    InfoStrip: ({ message, onAction }: { message: string; onAction: () => void }) =>
      createElement('div', null, message, button({ accessibilityLabel: 'retry', onPress: onAction })),
    Input: (props: FieldProps) => {
      seen.field = props;
      return null;
    },
    LoadingState: ({ label }: { label: string }) => createElement('div', null, label),
    SearchIcon: () => null,
    SectionLabel: ({ children }: ButtonProps) => createElement('h2', null, children),
    Select: (props: PickerProps) => {
      seen.picker = props;
      return null;
    },
  };
});

import {
  type DirectoryComputer,
  ProfileDirectory,
} from '../../src/extensions/(frontend)/_components/ProfileDirectory.native';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

const DEV: DirectoryComputer = {
  id: 'dev',
  label: 'Dev',
  profiles: [
    { name: 'po', displayName: 'Po', source: 'Personal', isDefault: true },
    { name: 'tuck', displayName: 'Tuck', role: 'Reviews code', source: 'Personal' },
  ],
};
const STAGING: DirectoryComputer = {
  id: 'staging',
  label: 'Staging',
  profiles: [{ name: 'po', displayName: 'Po', source: 'Personal' }],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onOpen = vi.fn();
const onManage = vi.fn();
const onRetry = vi.fn();

const show = (computers: readonly DirectoryComputer[]) =>
  act(async () => root.render(createElement(ProfileDirectory, { computers, onOpen, onManage, onRetry })));
const headings = () => [...container.querySelectorAll('h2')].map((heading) => heading.textContent);
const press = (label: string) =>
  act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

it('opens a same-name profile and Manage on the computer they belong to', async () => {
  await show([DEV, STAGING]);
  const rows = [...container.querySelectorAll('button:not([aria-label])')] as HTMLButtonElement[];
  await act(async () => rows[2]!.click());
  expect(onOpen).toHaveBeenCalledWith('po', 'staging');
  await press('Manage profiles on Staging');
  expect(onManage).toHaveBeenCalledWith('staging');
});

it('searches roles, filters by computer, and clears both', async () => {
  await show([DEV, STAGING]);
  await act(async () => seen.field!.onChangeText(' REVIEWS '));
  expect(headings()).toEqual(['Dev']);
  await act(async () => seen.picker!.onValueChange('staging'));
  expect(container.textContent).toContain('No profiles match');
  await press('clear');
  expect(headings()).toEqual(['Dev', 'Staging']);
});

it('shows answered computers while others load, and never calls loading a failed search', async () => {
  await show([DEV, { id: 'lab', label: 'Lab' }]);
  expect(headings()).toEqual(['Dev']);
  expect(container.textContent).toContain('Loading profiles');
  await act(async () => seen.field!.onChangeText('zebra'));
  expect(container.textContent).not.toContain('No profiles match');
});

it('names a computer that is not answering, retries, and keeps an empty computer manageable', async () => {
  await show([
    { ...DEV, profiles: [] },
    { id: 'travel', label: 'Travel', unavailable: true },
  ]);
  expect(container.textContent).toContain('unavailable on Travel');
  expect(headings()).toEqual(['Dev']);
  expect(container.textContent).toContain('No profiles yet');
  await press('retry');
  expect(onRetry).toHaveBeenCalledOnce();
});

it('offers computer search only for a long list and falls back to all when the chosen one leaves', async () => {
  await show([DEV, STAGING]);
  expect(seen.picker!.searchPlaceholder).toBeUndefined();
  await act(async () => seen.picker!.onValueChange('staging'));
  await show([DEV]);
  expect(seen.picker!.value).toBe('');
  expect(headings()).toEqual(['Dev']);
  await show(Array.from({ length: 8 }, (_, index) => ({ ...DEV, id: `${index}` })));
  expect(seen.picker!.searchPlaceholder).toBe('Search computers');
});
