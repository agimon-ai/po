import { WORKSPACE_SANDBOX_STATES, type WorkspaceSandboxState, type WorkspaceSummary } from '../../types/hub';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSandboxState(value: unknown): value is WorkspaceSandboxState {
  return typeof value === 'string' && (WORKSPACE_SANDBOX_STATES as readonly string[]).includes(value);
}

/**
 * The one strict reading of a workspace summary, shared by the REST answers and
 * the live hub feed. Unknown or malformed optional fields are dropped rather
 * than trusted, so a newer host state never reaches the switch as a guess.
 * DOM-free, so native hosts read workspaces the same way the cockpit does.
 */
export function asWorkspace(value: unknown): WorkspaceSummary | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.root !== 'string') return undefined;
  return {
    id: value.id,
    root: value.root,
    ...(value.kind === 'session' ? { kind: value.kind } : {}),
    ...(typeof value.instructions === 'string' ? { instructions: value.instructions } : {}),
    ...(typeof value.name === 'string' && value.name !== '' ? { name: value.name } : {}),
    ...(typeof value.available === 'boolean' ? { available: value.available } : {}),
    ...(typeof value.sandbox === 'string' && value.sandbox !== '' ? { sandbox: value.sandbox } : {}),
    ...(isSandboxState(value.sandboxState) ? { sandboxState: value.sandboxState } : {}),
    ...(typeof value.sandboxReason === 'string' && value.sandboxReason !== ''
      ? { sandboxReason: value.sandboxReason }
      : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
  };
}
