import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

import type {} from '../src/types/unistyles';

const hooks = vi.hoisted(() => ({ cursor: 0, values: [] as unknown[] }));
const capture = vi.hoisted(() => ({ presses: [] as Record<string, unknown>[] }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffect: (fn: () => unknown) => {
    fn();
  },
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [
      hooks.values[index],
      (value: unknown) => {
        hooks.values[index] = value;
      },
    ];
  },
}));
vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Pressable: (props: Record<string, unknown>) => {
    capture.presses.push(props);
    return createElement('button', null, props.children as ReactNode);
  },
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({ itemLabel: () => ({}) }) } }));
vi.mock('@agimon-ai/po-native-components', () => {
  const icon = () => null;
  const pass = ({ children }: { children?: ReactNode }) => children;
  return {
    Button: (props: Record<string, unknown>) => {
      capture.presses.push(props);
      return createElement('button', null, props.children as ReactNode);
    },
    CheckIcon: icon,
    EditIcon: icon,
    FolderIcon: icon,
    fontOf: icon,
    Input: icon,
    Label: pass,
    ListRow: icon,
    PlusIcon: icon,
    Sheet: pass,
    SheetBody: pass,
    SheetContent: pass,
    SheetHeader: pass,
    SheetTitle: pass,
    Spinner: icon,
    Textarea: icon,
    TrashIcon: icon,
  };
});

import { SessionMenuSheet, WorkspaceMenuSheet } from '../src/components/SessionMenus';

beforeEach(() => {
  hooks.cursor = 0;
  hooks.values = [];
  capture.presses = [];
});

const labelled = (text: string) =>
  capture.presses.find((item) => renderToStaticMarkup(item.children as ReactNode).includes(text));

it.each([
  { assistant: true, coordinator: true, title: 'Coordinator' },
  { assistant: true, coordinator: false, title: 'Assistant' },
  { assistant: false, coordinator: false, title: 'Session' },
])('heads the session menu with $title', ({ assistant, coordinator, title }) => {
  const html = renderToStaticMarkup(
    <SessionMenuSheet
      session={railSession({ id: 'mac/example', assistant, coordinator, name: 'Example' })}
      actions={templateRailStub().rail.actions}
      onClose={vi.fn()}
    />,
  );
  expect(html).toContain(title);
});

it('closes the session menu before opening sharing with its qualified identity', () => {
  const order: string[] = [];
  const openSessionSharing = vi.fn(() => {
    order.push('sharing');
  });
  renderToStaticMarkup(
    <SessionMenuSheet
      session={railSession({ id: 'mac-b/same' })}
      actions={{ ...templateRailStub().rail.actions, openSessionSharing }}
      onClose={() => {
        order.push('close');
      }}
    />,
  );
  (labelled('Share session')!.onPress as () => void)();
  expect(openSessionSharing).toHaveBeenCalledExactlyOnceWith('mac-b/same');
  expect(order).toEqual(['close', 'sharing']);
});

it('does not offer sharing when an older provider has no sharing action', () => {
  renderToStaticMarkup(
    <SessionMenuSheet
      session={railSession({ id: 'old' })}
      actions={{ ...templateRailStub().rail.actions, openSessionSharing: undefined }}
      onClose={vi.fn()}
    />,
  );
  expect(labelled('Share session')).toBeUndefined();
});

it.each(['menu', 'rename', 'confirm', 'move'])(
  'keeps sharing readable and hides mutations after a downgrade from %s',
  (step) => {
    hooks.values[0] = step;
    const actions = { ...templateRailStub().rail.actions, openSessionSharing: vi.fn(), setSessionRole: vi.fn() };
    const render = (canInteract: boolean) => {
      hooks.cursor = 0;
      capture.presses = [];
      return renderToStaticMarkup(
        <SessionMenuSheet
          session={railSession({ id: 'host/view', canInteract, coordinatorEligible: true })}
          actions={actions}
          onClose={vi.fn()}
        />,
      );
    };
    const hidden = render(false);
    expect(labelled('Share session')).toBeDefined();
    for (const label of ['Rename', 'Groups', 'Resume', 'Restart', 'Remove', 'Make coordinator'])
      expect(hidden).not.toContain(label);
    hooks.values[0] = 'menu';
    expect(render(true)).toContain('Rename');
    expect(render(false)).not.toContain('Rename');
  },
);

it.each([{ restarting: true }, { restartBlocked: true }])('disables role changes while busy: %j', (state) => {
  renderToStaticMarkup(
    <SessionMenuSheet
      session={railSession({ id: 'busy', coordinatorEligible: true, ...state })}
      actions={{ ...templateRailStub().rail.actions, setSessionRole: vi.fn() }}
      scope="Home"
      onClose={vi.fn()}
    />,
  );
  expect(labelled('Make coordinator')?.disabled).toBe(true);
});

it.each([
  // An active turn reaches the menu as restartBlocked; background work on an idle turn does not.
  { state: { status: 'running · 1m', running: true, restartBlocked: true }, disabled: true },
  { state: { status: 'running', running: true }, disabled: false },
])('gates role changes on restart facts, not the running display: %j', ({ state, disabled }) => {
  renderToStaticMarkup(
    <SessionMenuSheet
      session={railSession({ id: 'work', coordinatorEligible: true, ...state })}
      actions={{ ...templateRailStub().rail.actions, setSessionRole: vi.fn() }}
      scope="Home"
      onClose={vi.fn()}
    />,
  );
  expect(labelled('Make coordinator')?.disabled).toBe(disabled);
});

it.each([false, undefined])('hides role actions when the shared hint is %j', (coordinatorEligible) => {
  const html = renderToStaticMarkup(
    <SessionMenuSheet
      session={railSession({ id: 'old-host', coordinatorEligible })}
      actions={{ ...templateRailStub().rail.actions, setSessionRole: vi.fn() }}
      scope="Home"
      onClose={vi.fn()}
    />,
  );
  expect(html).not.toContain('Make coordinator');
  expect(html).not.toContain('Make regular session');
});

it('shows role action failures inline and sends the session identity', async () => {
  const setSessionRole = vi.fn(async () => ({ error: 'Role change refused' }));
  const close = vi.fn();
  const render = () => {
    hooks.cursor = 0;
    capture.presses = [];
    return renderToStaticMarkup(
      <SessionMenuSheet
        session={railSession({ id: 'host/session', coordinatorEligible: true })}
        actions={{ ...templateRailStub().rail.actions, setSessionRole }}
        scope="Home"
        onClose={close}
      />,
    );
  };
  render();
  await (labelled('Make coordinator')!.onPress as () => Promise<void>)();
  expect(setSessionRole).toHaveBeenCalledExactlyOnceWith('host/session', true);
  expect(close).not.toHaveBeenCalled();
  expect(render()).toContain('Role change refused');
});

it('clears the busy flag and shows the reason when removing throws', async () => {
  const removeSession = vi.fn(async () => {
    throw new Error('Workspace is unavailable.');
  });
  const close = vi.fn();
  const render = () => {
    hooks.cursor = 0;
    capture.presses = [];
    return renderToStaticMarkup(
      <SessionMenuSheet
        session={railSession({ id: 'host/polo', name: 'polo' })}
        actions={{ ...templateRailStub().rail.actions, removeSession }}
        scope="Home"
        onClose={close}
      />,
    );
  };
  // The first state is the step: start on the remove confirmation.
  hooks.values[0] = 'confirm';
  render();
  await (labelled('Remove')!.onPress as () => Promise<void>)();
  expect(removeSession).toHaveBeenCalledExactlyOnceWith('host/polo');
  const html = render();
  expect(html).toContain('Workspace is unavailable.');
  // Not stuck: Cancel is pressable again, so the sheet can close and serve another session.
  expect(labelled('Cancel')?.disabled).toBe(false);
  expect(close).not.toHaveBeenCalled();
});

it.each([false, undefined])(
  'offers workspace Add assistant even when the coordinator hint is %j',
  (canAddCoordinator) => {
    const workspace = templateRailStub().rail.workspaces[0]!;
    const html = renderToStaticMarkup(
      <WorkspaceMenuSheet
        workspace={{ ...workspace, canAddCoordinator }}
        actions={{ ...templateRailStub().rail.actions, addCoordinator: vi.fn() }}
        onClose={vi.fn()}
      />,
    );
    expect(html).toContain('Add assistant');
  },
);

it('adds an assistant to the qualified workspace and keeps failures visible', async () => {
  const workspace = {
    ...templateRailStub().rail.workspaces[0]!,
    id: 'host/workspace',
    canAddCoordinator: true,
    sessions: [],
  };
  const addCoordinator = vi.fn(async () => ({ error: 'Workspace is read-only' }));
  const close = vi.fn();
  const render = () => {
    hooks.cursor = 0;
    capture.presses = [];
    return renderToStaticMarkup(
      <WorkspaceMenuSheet
        workspace={workspace}
        actions={{ ...templateRailStub().rail.actions, addCoordinator }}
        onClose={close}
      />,
    );
  };
  render();
  await (labelled('Add assistant')!.onPress as () => Promise<void>)();
  expect(addCoordinator).toHaveBeenCalledExactlyOnceWith('host/workspace');
  expect(close).not.toHaveBeenCalled();
  expect(render()).toContain('Workspace is read-only');
});

it('offers Pin/Unpin for view-only eligible sessions, hides for ineligible or stale, and keeps save errors visible', async () => {
  const setSessionPinned = vi.fn(async () => ({ error: 'Keychain locked' }));
  const close = vi.fn();
  const viewOnly = railSession({ id: 'view-1', canInteract: false, pinEligible: true, pinned: false });

  const renderSheet = (session: typeof viewOnly, stale = false) => {
    hooks.cursor = 0;
    capture.presses = [];
    return renderToStaticMarkup(
      <SessionMenuSheet
        session={session}
        stale={stale}
        actions={{ ...templateRailStub().rail.actions, setSessionPinned }}
        onClose={close}
      />,
    );
  };

  expect(renderSheet(viewOnly)).toContain('Pin session');
  await (labelled('Pin session')!.onPress as () => Promise<void>)();
  expect(setSessionPinned).toHaveBeenCalledWith('view-1', true);
  expect(close).not.toHaveBeenCalled();
  expect(renderSheet(viewOnly)).toContain('Keychain locked');

  hooks.values = [];
  const pinnedSession = railSession({ id: 'view-1', canInteract: false, pinEligible: true, pinned: true });
  expect(renderSheet(pinnedSession)).toContain('Unpin session');

  hooks.values = [];
  expect(renderSheet(pinnedSession, true)).not.toContain('Unpin session');

  hooks.values = [];
  const ineligible = railSession({ id: 'child-1', nested: true, pinEligible: false });
  expect(renderSheet(ineligible)).not.toContain('Pin session');
});

it('renders Pin/Unpin first for connected coordinators with exact qualified ID, hides when stale, and surfaces save errors', async () => {
  const setSessionPinned = vi.fn(async () => undefined);
  const close = vi.fn();
  const coordinator = railSession({
    id: 'host-a/coord-1',
    name: 'Alpha Coordinator',
    coordinator: true,
    coordinatorEligible: true,
    canInteract: true,
    pinEligible: true,
    pinned: false,
  });

  const renderSheet = (
    session: typeof coordinator,
    opts: { stale?: boolean; setPin?: ReturnType<typeof templateRailStub>['rail']['actions']['setSessionPinned'] } = {},
  ) => {
    hooks.cursor = 0;
    capture.presses = [];
    return renderToStaticMarkup(
      <SessionMenuSheet
        session={session}
        scope="Alpha"
        stale={opts.stale ?? false}
        actions={{
          ...templateRailStub().rail.actions,
          openSessionSharing: vi.fn(),
          setSessionRole: vi.fn(async () => undefined),
          setSessionPinned: opts.setPin ?? setSessionPinned,
        }}
        onClose={close}
      />,
    );
  };

  renderSheet(coordinator);
  expect(renderToStaticMarkup(capture.presses[0]?.children as ReactNode)).toContain('Pin session');
  await (labelled('Pin session')!.onPress as () => Promise<void>)();
  expect(setSessionPinned).toHaveBeenCalledWith('host-a/coord-1', true);
  expect(close).toHaveBeenCalledOnce();

  // Unpinning a pinned Coordinator also renders first and forwards exact qualified ID.
  hooks.values = [];
  close.mockClear();
  const pinnedCoordinator = { ...coordinator, pinned: true };
  renderSheet(pinnedCoordinator);
  expect(renderToStaticMarkup(capture.presses[0]?.children as ReactNode)).toContain('Unpin session');
  await (labelled('Unpin session')!.onPress as () => Promise<void>)();
  expect(setSessionPinned).toHaveBeenCalledWith('host-a/coord-1', false);
  expect(close).toHaveBeenCalledOnce();

  // Stale Coordinator hides Pin/Unpin.
  hooks.values = [];
  expect(renderSheet(pinnedCoordinator, { stale: true })).not.toContain('Unpin session');

  // Save failure keeps the sheet open and displays the error.
  hooks.values = [];
  close.mockClear();
  const failingPin = vi.fn(async () => ({ error: 'Storage full' }));
  renderSheet(coordinator, { setPin: failingPin });
  await (labelled('Pin session')!.onPress as () => Promise<void>)();
  expect(failingPin).toHaveBeenCalledWith('host-a/coord-1', true);
  expect(close).not.toHaveBeenCalled();
  expect(renderSheet(coordinator, { setPin: failingPin })).toContain('Storage full');

  // Ineligible nested coordinator keeps Pin/Unpin hidden.
  hooks.values = [];
  const ineligible = { ...coordinator, id: 'host-a/nested-coord', nested: true, pinEligible: false };
  expect(renderSheet(ineligible)).not.toContain('Pin session');
});
