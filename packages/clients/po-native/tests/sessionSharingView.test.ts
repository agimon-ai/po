import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'button',
  fontOf: (value: string) => value,
  Label: 'label',
  Select: 'select',
  Sheet: 'sheet',
  SheetBody: 'body',
  SheetContent: 'content',
  SheetDescription: 'description',
  SheetFooter: 'footer',
  SheetHeader: 'header',
  SheetTitle: 'title',
  Spinner: 'spinner',
}));
vi.mock('react-native', () => ({ Text: 'text', View: 'view' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
import { SessionSharingView, type SessionSharingViewProps } from '../src/screens/SessionSharingView';

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [element, ...elements(element.props.children), ...elements(element.props.footer)];
}
const props = (): SessionSharingViewProps => ({
  open: true,
  state: 'ready',
  visibility: 'private',
  grants: { ari: 'view' },
  teammates: [
    { id: 'ari', name: 'Ari', email: 'ari@example.com' },
    { id: 'jules', name: 'Jules', email: 'jules@example.com' },
  ],
  owner: { name: 'Maya', email: 'maya@example.com' },
  description: 'Refresh · Studio Mac',
  teamName: 'Studio Team',
  canSave: true,
  onVisibility: vi.fn(),
  onGrant: vi.fn(),
  onSave: vi.fn(),
  onClose: vi.fn(),
});
const textOf = (node: unknown): string => {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in node)
    return textOf((node as ReactElement<{ children?: unknown }>).props.children);
  return '';
};
it('the real view wires visibility, permission, add, save and close without stories or infrastructure', () => {
  const input = props();
  const tree = elements(SessionSharingView(input));
  const select = (title: string) => tree.find((element) => element.type === 'select' && element.props.title === title)!;
  (select('Who can view').props.onValueChange as (value: string) => void)('team');
  expect(input.onVisibility).toHaveBeenCalledWith('team');
  (select('Access for Ari').props.onValueChange as (value: string) => void)('none');
  expect(input.onGrant).toHaveBeenCalledWith('ari', 'none');
  (select('Add a teammate').props.onValueChange as (value: string) => void)('jules');
  expect(input.onGrant).toHaveBeenCalledWith('jules', 'view');
  const save = tree.find((element) => element.type === 'button' && element.props.children === 'Save changes')!;
  (save.props.onPress as () => void)();
  expect(input.onSave).toHaveBeenCalledOnce();
  const sheet = tree.find((element) => element.type === 'sheet')!;
  (sheet.props.onOpenChange as (open: boolean) => void)(false);
  expect(input.onClose).toHaveBeenCalledOnce();
});
it.each(['viewer', 'inherited'] as const)('makes %s controls read-only and removes Save and Add', (state) => {
  const tree = elements(SessionSharingView({ ...props(), state, canSave: false, inheritedName: 'Parent' }));
  expect(tree.filter((element) => element.type === 'select').every((element) => element.props.disabled)).toBe(true);
  expect(tree.find((element) => element.props.children === 'Save changes')).toBeUndefined();
  expect(tree.find((element) => element.props.title === 'Add a teammate')).toBeUndefined();
});
it.each(['loading', 'saving'] as const)('disables Save while %s', (state) => {
  const tree = elements(SessionSharingView({ ...props(), state }));
  expect(tree.find((element) => element.props.children === 'Save changes')!.props.disabled).toBe(true);
});
it('keeps shared-OS warning, Team baseline explanation and real failure visible', () => {
  const tree = SessionSharingView({
    ...props(),
    visibility: 'team',
    error: 'Host unavailable. Your edits are still here.',
  });
  const text = elements(tree)
    .map((element) => textOf(element.props.children))
    .join(' ');
  expect(text).toContain('not isolated files or processes');
  expect(text).toContain('Removing added access does not remove Team view access');
  expect(text).toContain('Choose Private');
  expect(text).toContain('Your edits are still here');
  expect(text).toContain('There are no public links');
});
