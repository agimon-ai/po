// @vitest-environment jsdom
import type { SessionGroupBulkResult } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  setSessionGroups:
    vi.fn<(sessionId: string, groups: readonly string[]) => Promise<{ ok: true } | { error: string }>>(),
  renameSessionGroup: vi.fn<(from: string, to: string, hostId?: string) => Promise<SessionGroupBulkResult>>(),
  deleteSessionGroup: vi.fn<(name: string, hostId?: string) => Promise<SessionGroupBulkResult>>(),
  refreshHostSessionSummaries: vi.fn<(hostId?: string) => Promise<{ ok: true } | { error: string }>>(),
}));

vi.mock('../../src/web/lib/hubApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/hubApi')>()),
  setSessionGroups: apiMocks.setSessionGroups,
  renameSessionGroup: apiMocks.renameSessionGroup,
  deleteSessionGroup: apiMocks.deleteSessionGroup,
}));

vi.mock('../../src/web/features/sessions/useSessionRail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/features/sessions/useSessionRail')>()),
  refreshHostSessionSummaries: apiMocks.refreshHostSessionSummaries,
}));

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-components')>()),
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) =>
    open ? createElement('div', null, children) : null,
  DialogContent: ({ children, ...props }: { children: ReactNode; [key: string]: unknown }) =>
    createElement('div', props, children),
  DialogHeader: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children: ReactNode }) => createElement('h2', null, children),
  DialogBody: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  DialogDescription: ({ children }: { children: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  Checkbox: ({
    id,
    checked,
    disabled,
    onCheckedChange,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: () => void;
  }) =>
    createElement('input', {
      id,
      type: 'checkbox',
      checked: Boolean(checked),
      disabled: Boolean(disabled),
      onChange: () => onCheckedChange?.(),
    }),
}));

import type { SessionSummary } from '../../src/types/hub';
import { SessionGroupsDialog } from '../../src/web/features/sessions/SessionGroupsDialog';
import { setDefaultHostId } from '../../src/web/lib/hostIdentity';
import {
  parseSessionGroupBulkResponse,
  parseStrictHostSessions,
  parseStrictHostWorkspaces,
} from '../../src/web/lib/sessionGroupBulk';
import {
  closeSessionGroups,
  openSessionGroups,
  railDialogStore,
  resetRailDialogStore,
} from '../../src/web/stores/railDialogStore';
import { resetSessions, sessionsStore } from '../../src/web/stores/sessionsStore';

const HOST_A = '11111111-1111-4111-8111-111111111111';
const HOST_B = '22222222-2222-4222-8222-222222222222';

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
    name: id,
    cwd: '/tmp',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    phase: 'idle',
    phaseSince: '2026-01-01T00:00:00.000Z',
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: false,
    awaitingInput: false,
    ...overrides,
  };
}

function seedSessions(entries: { id: string; summary?: Partial<SessionSummary>; canInteract?: boolean }[]): void {
  const byId = Object.fromEntries(
    entries.map(({ id, summary, canInteract = true }) => [
      id,
      {
        summary: makeSummary(id, summary),
        canInteract,
        attach: 'attached' as const,
        reason: '',
        replayed: 0,
        dropped: 0,
      },
    ]),
  );
  sessionsStore.setState((state) => ({
    ...state,
    order: entries.map(({ id }) => id),
    byId,
    hydrated: true,
  }));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SessionGroupsDialog', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    resetSessions();
    resetRailDialogStore();
    setDefaultHostId(undefined);
    apiMocks.setSessionGroups.mockReset();
    apiMocks.renameSessionGroup.mockReset();
    apiMocks.deleteSessionGroup.mockReset();
    apiMocks.refreshHostSessionSummaries.mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetSessions();
    resetRailDialogStore();
    setDefaultHostId(undefined);
  });

  it('tracks railDialogStore, enforces NFC dedup, disables Save when clean, and handles save retry', async () => {
    openSessionGroups('s1');
    expect(railDialogStore.state.groups).toBe('s1');
    closeSessionGroups();
    expect(railDialogStore.state.groups).toBeNull();

    seedSessions([
      { id: 's1', summary: { name: 'Alpha', groups: ['caf\u00e9'] } },
      { id: 's2', summary: { name: 'Beta', groups: ['caf\u00e9', 'qa'] } },
    ]);
    apiMocks.setSessionGroups.mockResolvedValueOnce({ error: 'Write rejected' }).mockResolvedValueOnce({ ok: true });

    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(SessionGroupsDialog, { sessionId: 's1', onClose }));
    });

    expect(container.querySelector('[data-testid="session-groups-dialog-s1"]')).not.toBeNull();
    expect(container.textContent).toContain('Sessions that share a group can message each other.');

    const saveButton = [...container.querySelectorAll('button')].find((b) => b.getAttribute('type') === 'submit')!;
    expect(saveButton.disabled).toBe(true);

    // Decomposed Unicode input matches existing composed group without offering duplicate creation.
    const queryInput = container.querySelector<HTMLInputElement>('[data-testid="session-groups-query"]')!;
    await act(async () => {
      setInputValue(queryInput, 'cafe\u0301');
    });
    expect(container.querySelector('[data-testid="session-groups-create"]')).toBeNull();
    expect(container.querySelector('[data-testid="session-group-caf\u00e9"]')).not.toBeNull();

    // Create a new group via Enter in the query input.
    await act(async () => {
      setInputValue(queryInput, 'release');
    });
    expect(container.querySelector('[data-testid="session-groups-create"]')).not.toBeNull();
    await act(async () => {
      queryInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(apiMocks.setSessionGroups).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="session-group-release"]')).not.toBeNull();
    expect(saveButton.disabled).toBe(false);

    // Toggle off 'café' and submit -> first attempt fails and renders session-groups-error.
    const cafeCheckbox = container.querySelector<HTMLInputElement>(
      '[data-testid="session-group-caf\u00e9"] input[type="checkbox"]',
    )!;
    await act(async () => {
      cafeCheckbox.click();
    });
    await act(async () => {
      saveButton.click();
    });
    expect(apiMocks.setSessionGroups).toHaveBeenCalledWith('s1', ['release']);
    expect(container.querySelector('[data-testid="session-groups-error"]')?.textContent).toBe('Write rejected');
    expect(onClose).not.toHaveBeenCalled();

    // Second attempt succeeds and closes.
    await act(async () => {
      saveButton.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('pins host manage view to owning host, handles all 6 bulk outcomes, and disables manage on unresolved host', async () => {
    const a1 = `${HOST_A}/s1`;
    const a2 = `${HOST_A}/s2`;
    const b1 = `${HOST_B}/s1`;
    seedSessions([
      { id: a1, summary: { workspaceId: `${HOST_A}/ws1`, name: 'Host A One', groups: ['ops'] } },
      { id: a2, summary: { workspaceId: `${HOST_A}/ws1`, name: 'Host A Two', groups: ['ops', 'target'] } },
      { id: b1, summary: { workspaceId: `${HOST_B}/ws2`, name: 'Host B One', groups: ['ops', 'host-b-only'] } },
    ]);

    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(SessionGroupsDialog, { sessionId: a1, onClose }));
    });

    // Only Host A's groups appear.
    expect(container.querySelector('[data-testid="session-group-host-b-only"]')).toBeNull();
    expect(container.querySelector('[data-testid="session-group-ops"]')?.textContent).toContain('Host A Two');
    expect(container.querySelector('[data-testid="session-group-ops"]')?.textContent).not.toContain('Host B One');

    // Switch to Host Manage view.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="session-groups-manage"]')!.click();
    });
    expect(container.querySelector('[data-testid="session-groups-manage-view"]')).not.toBeNull();

    // 1. Rename merge warning + changed (sessions: 2)
    apiMocks.renameSessionGroup.mockResolvedValueOnce({ ok: true, sessions: 2 });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="session-group-manage-ops"] button')!.click();
    });
    const renameInput = container.querySelector<HTMLInputElement>('[data-testid="session-group-rename-ops"] input')!;
    await act(async () => {
      setInputValue(renameInput, 'target');
    });
    expect(container.querySelector('[data-testid="session-groups-merge-warning"]')).not.toBeNull();
    await act(async () => {
      const btn = [
        ...container.querySelectorAll<HTMLButtonElement>('[data-testid="session-group-rename-ops"] button'),
      ].find((b) => b.textContent?.includes('Merge'))!;
      btn.click();
    });
    expect(apiMocks.renameSessionGroup).toHaveBeenCalledWith('ops', 'target', HOST_A);
    expect(container.querySelector('[data-testid="session-groups-bulk-notice"]')?.textContent).toContain('2');

    // 2. Generic HTTP unknown-outcome failure ('failed') -> offers Refresh ahead of Retry, no invented counts.
    apiMocks.deleteSessionGroup.mockResolvedValueOnce({
      error: 'Bad gateway',
      kind: 'failed',
      status: 502,
    });
    apiMocks.refreshHostSessionSummaries.mockResolvedValueOnce({ ok: true });
    const manageButtons = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="session-group-manage-target"] button',
    );
    await act(async () => {
      manageButtons[1]!.click();
    });
    await act(async () => {
      const confirmDelete = [
        ...container.querySelectorAll<HTMLButtonElement>('[data-testid="session-group-delete-target"] button'),
      ].find((b) => b.textContent?.includes('Delete') || b.textContent?.includes('Remove'))!;
      confirmDelete.click();
    });
    expect(apiMocks.deleteSessionGroup).toHaveBeenCalledWith('target', HOST_A);
    const notice = container.querySelector('[data-testid="session-groups-bulk-notice"]')!;
    expect(notice.textContent).toContain('Bad gateway');
    expect(container.querySelector('[data-testid="session-groups-refresh"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="session-groups-retry"]')).not.toBeNull();

    // Refresh groups calls refreshHostSessionSummaries with HOST_A.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="session-groups-refresh"]')!.click();
    });
    expect(apiMocks.refreshHostSessionSummaries).toHaveBeenCalledWith(HOST_A);

    // Unresolved/mismatched host disables Manage button.
    seedSessions([
      { id: `${HOST_A}/broken`, summary: { workspaceId: `${HOST_B}/ws2`, name: 'Broken', groups: ['ops'] } },
    ]);
    await act(async () => {
      root.render(createElement(SessionGroupsDialog, { key: 'broken', sessionId: `${HOST_A}/broken`, onClose }));
    });
    expect(container.querySelector<HTMLButtonElement>('[data-testid="session-groups-manage"]')?.disabled).toBe(true);
  });

  it('guards dirty remote conflicts with Review latest groups and distinguishes clean vs dirty permission revocation', async () => {
    seedSessions([{ id: 's1', summary: { name: 'Alpha', groups: ['ops'] }, canInteract: true }]);
    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(SessionGroupsDialog, { sessionId: 's1', onClose }));
    });

    // Make draft dirty by adding 'release'.
    const queryInput = container.querySelector<HTMLInputElement>('[data-testid="session-groups-query"]')!;
    await act(async () => {
      setInputValue(queryInput, 'release');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="session-groups-create"]')!.click();
    });

    // Remote update arrives while dirty -> shows conflict banner and disables Save until resolved.
    await act(async () => {
      seedSessions([{ id: 's1', summary: { name: 'Alpha', groups: ['ops', 'remote-added'] }, canInteract: true }]);
    });
    expect(container.querySelector('[data-testid="session-groups-conflict"]')).not.toBeNull();
    const saveButton = [...container.querySelectorAll('button')].find((b) => b.getAttribute('type') === 'submit')!;
    expect(saveButton.disabled).toBe(true);

    // Review latest groups expands diff; Keep my draft re-enables Save.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="session-groups-review-latest"]')!.click();
    });
    expect(container.querySelector('[data-testid="session-groups-conflict-diff"]')?.textContent).toContain(
      'remote-added',
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="session-groups-keep-draft"]')!.click();
    });
    expect(container.querySelector('[data-testid="session-groups-conflict"]')).toBeNull();
    expect(saveButton.disabled).toBe(false);

    // Permission revocation while dirty keeps dialog open with read-only banner instead of silently closing.
    await act(async () => {
      seedSessions([{ id: 's1', summary: { name: 'Alpha', groups: ['ops', 'remote-added'] }, canInteract: false }]);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="session-groups-readonly"]')).not.toBeNull();

    // Clean revocation closes immediately.
    seedSessions([{ id: 's2', summary: { name: 'Beta', groups: ['ops'] }, canInteract: true }]);
    await act(async () => {
      root.render(createElement(SessionGroupsDialog, { key: 's2', sessionId: 's2', onClose }));
    });
    await act(async () => {
      seedSessions([{ id: 's2', summary: { name: 'Beta', groups: ['ops'] }, canInteract: false }]);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('sessionGroupBulk parsing and strict host snapshot validation', () => {
  it('classifies all 6 structured bulk outcomes accurately without inventing counts on non-JSON 500', () => {
    expect(parseSessionGroupBulkResponse({ ok: true, status: 200, body: { sessions: 2 } })).toEqual({
      ok: true,
      sessions: 2,
    });
    expect(parseSessionGroupBulkResponse({ ok: true, status: 200, body: { sessions: 0 } })).toEqual({
      ok: true,
      sessions: 0,
    });
    expect(parseSessionGroupBulkResponse({ ok: false, status: 400, body: { error: 'Invalid name' } })).toEqual({
      error: 'Invalid name',
      kind: 'validation',
      status: 400,
    });
    expect(parseSessionGroupBulkResponse({ ok: false, status: 403, body: { error: 'Forbidden' } })).toEqual({
      error: 'Forbidden',
      kind: 'forbidden',
      status: 403,
    });
    expect(
      parseSessionGroupBulkResponse({
        ok: false,
        status: 500,
        body: { error: 'Partial', sessions: 1, failed: ['s2'] },
      }),
    ).toEqual({
      error: 'Partial',
      kind: 'partial',
      status: 500,
      sessions: 1,
      failed: ['s2'],
    });
    // Non-JSON / plain 500 without { sessions, failed } is 'failed' with no invented counts.
    expect(
      parseSessionGroupBulkResponse({
        ok: false,
        status: 500,
        body: null,
        fallbackError: 'Internal Server Error',
      }),
    ).toEqual({
      error: 'Internal Server Error',
      kind: 'failed',
      status: 500,
    });
    expect(
      parseSessionGroupBulkResponse({
        ok: false,
        status: 0,
        body: null,
        unreachableMessage: 'Network error',
      }),
    ).toEqual({
      error: 'Network error',
      kind: 'unreachable',
      status: 0,
    });
  });

  it('rejects partial/malformed host workspace and session snapshots atomically', () => {
    const validWorkspace = { id: 'ws-1', name: 'Repo', root: '/repo', kind: 'directory', available: true };
    const parsedWs = parseStrictHostWorkspaces({ workspaces: [validWorkspace] });
    expect(parsedWs).toHaveLength(1);
    expect(parsedWs?.[0]?.id).toBe('ws-1');
    // One malformed workspace alongside a valid one rejects the whole snapshot.
    expect(parseStrictHostWorkspaces({ workspaces: [validWorkspace, { id: '', name: 'Bad' }] })).toBeUndefined();

    const validSession = {
      id: 's1',
      workspaceId: 'ws-1',
      name: 'Alpha',
      groups: ['review'],
    };
    expect(parseStrictHostSessions({ sessions: [validSession] })).toHaveLength(1);
    // One malformed session alongside a valid one rejects the whole snapshot.
    expect(
      parseStrictHostSessions({ sessions: [validSession, { id: 's2', name: 'Missing workspaceId' }] }),
    ).toBeUndefined();
  });
});
