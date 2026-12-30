import type { Store } from '@tanstack/store';

import type { WorkspaceSummary } from '../../types/hub';
import {
  fetchSandboxes,
  setWorkspaceSandbox,
  type SandboxProviders,
  type WorkspaceSandboxRequest,
} from '../lib/hubApi';
import { sessionStatusLine } from '../lib/sessionSummary';
import { dashboardStateFor } from './dashboardStateStore';
import type { SessionMeta } from './sessionsStore';
import { applyWorkspaceUpsert, workspacesStore } from './workspacesStore';

/**
 * The "Run in container" switch on a workspace's Defaults page: what the host
 * reports, mapped to the approved states, plus this page's own pending request,
 * its failure, and which confirmation is open.
 */

/** What the switch shows. */
export type RunInContainerState =
  | { kind: 'off' }
  | { kind: 'on' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'on-unavailable'; reason: string }
  | { kind: 'starting' }
  | { kind: 'stopping' }
  | { kind: 'error'; message: string };

/** The confirmation the switch opened; the off dialog picks its copy from the running sessions. */
export type RunInContainerDialog = 'on' | 'off' | undefined;

export interface RunningContainerSession {
  id: string;
  name: string;
  status: string;
}

export interface RunInContainerLocal {
  /** The PATCH in flight, by target. */
  pending?: WorkspaceSandboxRequest;
  /** The last PATCH this page sent, which Try again re-sends. */
  last?: WorkspaceSandboxRequest;
  /** Why the last PATCH failed. */
  error?: string;
  dialog?: RunInContainerDialog;
  /** The provider the person picked; unset uses the host's default. */
  selected?: string;
}

/** The host's id for "its highest-priority available provider". */
const DEFAULT_SANDBOX = 'default';
const PROVIDER_UNAVAILABLE =
  'The sandbox provider is not available. Turn on Help mode and ask Po to check the sandbox setup.';
const FOLDER_UNAVAILABLE = 'The workspace folder could not be opened. Check that it still exists and Po can read it.';
// The host records the switch before the sandbox starts, so this does not promise where new sessions run.
const DID_NOT_START = 'The sandbox could not start.';
const DID_NOT_STOP = 'The sandbox did not stop, so new sessions still start in it.';
const STOPPED_WORKING = 'The sandbox stopped, so new sessions cannot start in it.';

/** The host's sandbox providers, shared by every workspace page; empty until loaded. */
export function sandboxProvidersStore(): Store<SandboxProviders> {
  return dashboardStateFor<SandboxProviders>(JSON.stringify(['sandbox-providers']), { providers: [] });
}

export async function loadSandboxProviders(): Promise<void> {
  const loaded = await fetchSandboxes();
  if (loaded !== undefined) sandboxProvidersStore().setState(() => loaded);
}

export function selectSandbox(workspaceId: string, provider: string): void {
  runInContainerStore(workspaceId).setState((state) => ({ ...state, selected: provider }));
}

function selectedSandbox(local: RunInContainerLocal): string {
  return local.selected ?? sandboxProvidersStore().state.defaultId ?? DEFAULT_SANDBOX;
}

function keepSelected(local: RunInContainerLocal): Pick<RunInContainerLocal, 'selected'> {
  return local.selected === undefined ? {} : { selected: local.selected };
}

export function runInContainerStore(workspaceId: string): Store<RunInContainerLocal> {
  return dashboardStateFor<RunInContainerLocal>(JSON.stringify(['run-in-container', workspaceId]), {});
}

function sentence(lead: string, detail: string | undefined): string {
  return detail === undefined ? lead : `${lead} ${detail}`;
}

/** Server state first, then this page's request on top: a pending PATCH shows its target, a failed one stays red. */
export function runInContainerStateOf(workspace: WorkspaceSummary, local: RunInContainerLocal): RunInContainerState {
  if (local.pending !== undefined) return { kind: local.pending === null ? 'stopping' : 'starting' };
  if (local.error !== undefined) return { kind: 'error', message: local.error };
  const sandboxed = workspace.sandbox !== undefined;
  const reason = workspace.sandboxReason;
  if (workspace.available === false && !sandboxed) return { kind: 'unavailable', reason: FOLDER_UNAVAILABLE };
  switch (workspace.sandboxState) {
    case 'starting':
      return { kind: 'starting' };
    case 'stopping':
      return { kind: 'stopping' };
    case 'unavailable':
      return sandboxed
        ? { kind: 'on-unavailable', reason: reason ?? PROVIDER_UNAVAILABLE }
        : { kind: 'unavailable', reason: reason ?? PROVIDER_UNAVAILABLE };
    case 'failed':
      return { kind: 'error', message: sentence(sandboxed ? STOPPED_WORKING : DID_NOT_START, reason) };
    default:
      return { kind: sandboxed ? 'on' : 'off' };
  }
}

/**
 * The sessions the off dialog lists. While a workspace is sandboxed, every
 * session the hub lists for it runs in the sandbox; a dormant one is not
 * running, so it is left out.
 */
export function runningContainerSessions(
  byId: Readonly<Record<string, SessionMeta>>,
  order: readonly string[],
  workspaceId: string,
  now: number,
): RunningContainerSession[] {
  return order.flatMap((id) => {
    const meta = byId[id];
    if (meta === undefined) return [];
    const { summary } = meta;
    if (summary.workspaceId !== workspaceId || summary.dormant === true) return [];
    const status = sessionStatusLine(
      {
        attach: meta.attach,
        phase: summary.phase,
        phaseSince: summary.phaseSince,
        awaitingInput: summary.awaitingInput,
        everPrompted: summary.everPrompted,
        backgroundWorkActive: summary.backgroundWorkActive,
        lastSettledAt: summary.lastSettledAt,
        ...(summary.activity === undefined ? {} : { activity: summary.activity }),
      },
      now,
    );
    return [{ id, name: summary.name, status }];
  });
}

/** The switch only asks; nothing changes until the person confirms. */
export function askRunInContainer(workspaceId: string, checked: boolean): void {
  const store = runInContainerStore(workspaceId);
  if (store.state.pending !== undefined) return;
  store.setState((state) => ({ ...state, dialog: checked ? 'on' : 'off' }));
}

export function cancelRunInContainer(workspaceId: string): void {
  runInContainerStore(workspaceId).setState((state) => ({ ...state, dialog: undefined }));
}

async function send(workspaceId: string, sandbox: WorkspaceSandboxRequest): Promise<void> {
  const store = runInContainerStore(workspaceId);
  if (store.state.pending !== undefined) return;
  store.setState((state) => ({ pending: sandbox, last: sandbox, ...keepSelected(state) }));
  const result = await setWorkspaceSandbox(workspaceId, sandbox);
  if ('workspace' in result) {
    applyWorkspaceUpsert({ workspace: result.workspace });
    store.setState((state) => ({ last: state.last, ...keepSelected(state) }));
    return;
  }
  store.setState((state) => ({
    last: state.last,
    ...keepSelected(state),
    error: sentence(sandbox === null ? DID_NOT_STOP : DID_NOT_START, result.error),
  }));
}

/** Sends the PATCH the open dialog asked for. */
export async function confirmRunInContainer(workspaceId: string): Promise<void> {
  const local = runInContainerStore(workspaceId).state;
  if (local.dialog === undefined) return;
  await send(workspaceId, local.dialog === 'on' ? selectedSandbox(local) : null);
}

/**
 * Try again re-sends the last PATCH. After a reload there is none, and a host
 * failure is always the sandbox not running, so it asks for the workspace's
 * provider again, or the selected one when the record names none.
 */
export async function retryRunInContainer(workspaceId: string): Promise<void> {
  const local = runInContainerStore(workspaceId).state;
  const recorded = workspacesStore.state.byId[workspaceId]?.sandbox;
  await send(workspaceId, local.last !== undefined ? local.last : (recorded ?? selectedSandbox(local)));
}
