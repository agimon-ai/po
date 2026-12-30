// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { PresetEditorView, type PresetEditorViewProps } from '../../src/web/features/plugins/PresetEditorView';

it('counts unavailable members and offers only valid workspace actions from the keyboard', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const onMakeDefault = vi.fn();
  const props: PresetEditorViewProps = {
    scope: { kind: 'workspace', host: 'Mac', label: 'Project' },
    scopes: [],
    hideScopeSwitch: true,
    status: 'ready',
    plugins: [
      {
        id: 'notes',
        name: 'Notes',
        description: '',
        category: 'Writing',
        icon: 'puzzle',
        publisher: 'Po',
        source: 'po',
        install: 'installed',
        setup: 'needs-setup',
        inPresets: ['Daily'],
      },
    ],
    presets: [
      {
        name: 'Daily',
        description: 'My work',
        pluginIds: ['unavailable', 'notes'],
        isDefault: true,
        overridesHost: true,
      },
      { name: 'Research', description: 'Read', pluginIds: [], isDefault: false, inherited: true },
    ],
    onMakeDefault,
    onScopeChange: vi.fn(),
    onDraftChange: vi.fn(),
    onStartCreate: vi.fn(),
    onCreate: vi.fn(),
    onCancelCreate: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onOpenPlugin: vi.fn(),
    onDismissBlocked: vi.fn(),
  };
  try {
    await act(async () => root.render(createElement(PresetEditorView, props)));
    const rows = container.querySelectorAll('li');
    expect(rows[0]?.textContent).toContain('Default');
    expect(rows[0]?.textContent).toContain('2 plugins');
    expect(rows[0]?.textContent).toContain('Replaces');
    expect(rows[1]?.textContent).toContain('0 plugins');
    expect(rows[1]?.textContent).toContain('From Mac');
    expect(rows[0]?.textContent).not.toContain('Notes');
    const button = rows[1]?.querySelector('button');
    await act(async () => {
      button?.focus();
      button?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const actions = document.querySelectorAll<HTMLElement>('[role="menuitem"]');
    expect(Array.from(actions, (action) => action.textContent)).toEqual(['Make default here']);
    await act(async () => actions[0]?.click());
    expect(onMakeDefault).toHaveBeenCalledWith('Research');
    await act(async () => {
      rows[0]?.querySelector('button')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const local = document.querySelectorAll<HTMLElement>('[role="menuitem"]');
    expect(Array.from(local, (action) => action.textContent)).toEqual(['Rename', 'Delete', 'Open Notes']);
    await act(async () => local[2]?.click());
    expect(props.onOpenPlugin).toHaveBeenCalledWith(props.plugins[0]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
