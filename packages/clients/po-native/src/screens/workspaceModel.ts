export type WorkspacePageState = 'ready' | 'loading' | 'missing' | 'offline' | 'unavailable' | 'error';

/** A Workspace page never renders live plugin controls for a missing or unreachable owner. */
export function workspacePageState({
  hostStatus,
  workspace,
  loading,
  error,
}: {
  hostStatus?: 'connecting' | 'connected' | 'disconnected' | 'update_required';
  workspace?: { available?: boolean };
  loading: boolean;
  error?: string;
}): WorkspacePageState {
  if (hostStatus === undefined) return 'missing';
  if (hostStatus === 'connecting') return 'loading';
  if (hostStatus !== 'connected') return 'offline';
  if (loading) return 'loading';
  if (error) return 'error';
  if (workspace === undefined) return 'missing';
  if (workspace.available === false) return 'unavailable';
  return 'ready';
}
