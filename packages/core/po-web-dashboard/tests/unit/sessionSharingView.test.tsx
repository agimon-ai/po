import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock(import('@agimon-ai/po-core/web'), async (original) => {
  const web = await original();
  return { ...web, useT: () => web.t };
});

vi.mock('@agimon-ai/po-web-components', () =>
  Object.fromEntries(
    [
      'Button',
      'Dialog',
      'DialogBody',
      'DialogContent',
      'DialogDescription',
      'DialogFooter',
      'DialogHeader',
      'DialogTitle',
      'Label',
      'Select',
      'SelectContent',
      'SelectItem',
      'SelectTrigger',
      'SelectValue',
      'Spinner',
    ].map((name) => [name, name]),
  ),
);

import { SessionSharingView, type SessionSharingViewProps } from '../../src/web/features/session/SessionSharingView';

function nodes(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...nodes(node.props.children as ReactNode)];
}
function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return text(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}
function fixture(extra: Partial<SessionSharingViewProps> = {}) {
  const props: SessionSharingViewProps = {
    open: true,
    sessionName: 'Website refresh',
    hostName: 'Studio Mac',
    teamName: 'Studio Team',
    owner: { subject: 'maya', name: 'Maya Chen', email: 'maya@example.com', you: true },
    people: [
      { subject: 'maya', name: 'Maya Chen', email: 'maya@example.com' },
      { subject: 'ari', name: 'Ari Patel', email: 'ari@example.com' },
      { subject: 'jules', name: 'Jules Nguyen', email: 'jules@example.com' },
      { subject: 'mina', name: 'Mina Ali', email: 'mina@example.com' },
    ],
    draft: { visibility: 'private', grants: { ari: 'view', jules: 'interact' } },
    onDraft: vi.fn(),
    onSave: vi.fn(),
    onClose: vi.fn(),
    ...extra,
  };
  const tree = SessionSharingView(props);
  const all = nodes(tree);
  return { props, tree, all, selects: all.filter((node) => String(node.type) === 'Select') };
}

describe('approved sharing View composition, not browser rendering', () => {
  it('locks only the team visibility control on named-only hosts', () => {
    const { selects } = fixture({ namedOnly: true });
    expect(selects.find((node) => node.props.value === 'private')?.props.disabled).toBe(true);
    expect(selects.find((node) => node.props.value === 'view')?.props.disabled).toBe(false);
  });

  it('starts newly added people as viewers and retains removed grants as editable drafts', () => {
    const { props, selects } = fixture();
    const add = selects.find((node) => node.props.value === '')!;
    (add.props.onValueChange as (value: string) => void)('mina');
    expect(props.onDraft).toHaveBeenLastCalledWith({
      visibility: 'private',
      grants: { ari: 'view', jules: 'interact', mina: 'view' },
    });
    const ari = selects.find((node) => node.props.value === 'view')!;
    (ari.props.onValueChange as (value: string) => void)('none');
    expect(props.onDraft).toHaveBeenLastCalledWith({
      visibility: 'private',
      grants: { ari: 'none', jules: 'interact' },
    });
    expect(props.draft.grants.ari).toBe('view');
  });
  it('keeps saving and save failure explicit without replacing draft data', () => {
    const saving = fixture({ saving: true });
    expect(saving.selects.every((node) => node.props.disabled === true)).toBe(true);
    const save = saving.all.find((node) => node.props.loadingLabel === 'Saving sharing');
    expect(save?.props.loading).toBe(true);
    (saving.all[0]!.props.onOpenChange as (open: boolean) => void)(false);
    expect(saving.props.onClose).not.toHaveBeenCalled();
    const failed = fixture({ error: 'Could not confirm these changes. Your edits are still here.' });
    expect(failed.selects.find((node) => node.props.value === 'interact')).toBeDefined();
    expect(failed.all.some((node) => node.props.role === 'alert')).toBe(true);
  });
  it('makes viewers and inherited children read-only and names the governing parent', () => {
    for (const extra of [{ readOnly: true }, { inheritedFrom: 'Website refresh' }]) {
      const view = fixture(extra);
      expect(view.selects.every((node) => node.props.disabled === true)).toBe(true);
      expect(view.all.some((node) => node.props.loadingLabel === 'Saving sharing')).toBe(false);
    }
    expect(text(fixture({ inheritedFrom: 'Website refresh' }).tree)).toContain('Change sharing on the parent session.');
  });
  it('does not present missing authority as private or an empty editable roster', () => {
    const failed = fixture({ unavailable: true, error: 'Sign in to this session server.', onRetry: vi.fn() });
    expect(failed.selects).toHaveLength(0);
    expect(text(failed.tree)).not.toContain('No other members');
    expect(text(failed.tree)).toContain('Sign in to this session server.');
  });
  it('explains team baseline revocation and the shared-computer privacy boundary', () => {
    const view = fixture({ draft: { visibility: 'team', grants: { ari: 'view' } } });
    expect(text(view.tree)).toContain('No added access');
    expect(text(view.tree)).toContain('Removing added access does not remove Team view access.');
    expect(text(view.tree)).toContain('Private means hidden in Po, not isolated files or processes');
  });
});
