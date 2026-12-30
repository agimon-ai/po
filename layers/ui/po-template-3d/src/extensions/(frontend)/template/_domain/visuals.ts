import { advanceHandoff, type Handoff, type HandoffAction } from './handoff';

export type VerifiedOwnerSignal = { authGeneration: string | number } & (
  | { status: 'verified-account'; ownerKey: string }
  | { status: 'local-only' | 'unresolved' }
);
function sameOwner(a: VerifiedOwnerSignal, b: VerifiedOwnerSignal) {
  return (
    a.authGeneration === b.authGeneration &&
    a.status === b.status &&
    (a.status !== 'verified-account' || (b.status === 'verified-account' && a.ownerKey === b.ownerKey))
  );
}
export function storageKey(owner: VerifiedOwnerSignal) {
  if (owner.status === 'local-only') return 'po.web.3d.v1:local';
  if (owner.status !== 'verified-account' || !owner.ownerKey.trim() || owner.ownerKey.trim() === 'signed-in')
    return null;
  return 'po.web.3d.v1:verified:' + owner.ownerKey;
}
export interface VisualBinding {
  targetKind: 'scenery' | 'assistant';
  targetId: string;
  sourceSessionId: string;
  qualifiedWorkspaceId: string;
  hostId: string;
  assetPath: string;
  boundAt: number;
}
export function validBinding(value: unknown): value is VisualBinding {
  if (!value || typeof value !== 'object') return false;
  // Accept logical references only, never persisted preview data or handoff text.
  if (Object.keys(value).length !== 7) return false;
  const b = value as Partial<VisualBinding>;
  return (
    (b.targetKind === 'scenery' || b.targetKind === 'assistant') &&
    [b.targetId, b.sourceSessionId, b.qualifiedWorkspaceId, b.hostId].every(
      (id) => typeof id === 'string' && id.trim().length > 0,
    ) &&
    typeof b.boundAt === 'number' &&
    Number.isFinite(b.boundAt) &&
    b.boundAt >= 0 &&
    typeof b.assetPath === 'string' &&
    /^artifact:generated-images\/[a-z0-9-]{1,48}-[a-f0-9]{12}\.png$/u.test(b.assetPath)
  );
}
function sameTarget(a: VisualBinding, b: VisualBinding) {
  return (
    a.hostId === b.hostId &&
    a.qualifiedWorkspaceId === b.qualifiedWorkspaceId &&
    a.targetKind === b.targetKind &&
    a.targetId === b.targetId
  );
}
interface Preview {
  assetId: string;
  width: number;
  height: number;
  bytes: number;
}
export interface StudioPersonalState {
  owner: VerifiedOwnerSignal;
  generation: number;
  bindings: readonly VisualBinding[];
  handoff: Handoff;
  candidate: VisualBinding | null;
  preview: Preview | null;
  error: 'invalid' | 'unavailable' | 'decode' | null;
}
export function personalState(owner: VerifiedOwnerSignal): StudioPersonalState {
  return {
    owner,
    generation: 0,
    bindings: [],
    handoff: { phase: 'idle' },
    candidate: null,
    preview: null,
    error: null,
  };
}
export function persistence(state: StudioPersonalState) {
  const key = storageKey(state.owner);
  return key ? { key, bindings: state.bindings } : null;
}
type Action =
  | { type: 'owner'; owner: VerifiedOwnerSignal }
  | { type: 'restore'; key: string; generation: number; bindings: unknown }
  | { type: 'handoff'; owner: VerifiedOwnerSignal; action: HandoffAction }
  | { type: 'select'; binding: VisualBinding }
  | { type: 'decoded'; generation: number; preview: Preview }
  | { type: 'failed'; generation: number; error: 'unavailable' | 'decode'; assetId?: string }
  | { type: 'apply' }
  | { type: 'reset'; binding: VisualBinding };

// The caller owns actual decoded objects. Release returned handles synchronously,
// including late completions, without putting objects or URLs into persistence.
export function updatePersonal(
  state: StudioPersonalState,
  action: Action,
): { state: StudioPersonalState; dispose?: string } {
  const clear = { ...state, generation: state.generation + 1, candidate: null, preview: null, error: null };
  const released = state.preview ? { dispose: state.preview.assetId } : {};
  switch (action.type) {
    case 'owner': {
      const { owner } = action;
      if (sameOwner(state.owner, owner)) return { state };
      return { state: { ...personalState(owner), generation: clear.generation }, ...released };
    }
    case 'handoff':
      if (!sameOwner(state.owner, action.owner)) return { state };
      return { state: { ...state, handoff: advanceHandoff(state.handoff, action.action) } };
    case 'restore': {
      if (
        action.key !== storageKey(state.owner) ||
        action.generation !== state.generation ||
        !Array.isArray(action.bindings)
      )
        return { state };
      return { state: { ...state, bindings: action.bindings.filter(validBinding) } };
    }
    case 'select':
      return {
        state: validBinding(action.binding) ? { ...clear, candidate: action.binding } : { ...clear, error: 'invalid' },
        ...released,
      };
    case 'failed':
    case 'decoded': {
      const assetId = action.type === 'decoded' ? action.preview.assetId : action.assetId;
      const discard = assetId === undefined ? {} : { dispose: assetId };
      if (action.generation !== state.generation || !state.candidate || state.preview || state.error)
        return { state, ...discard };
      if (action.type === 'failed') return { state: { ...state, error: action.error }, ...discard };
      const { width, height, bytes } = action.preview;
      if (![width, height, bytes].every((n) => Number.isSafeInteger(n) && n > 0))
        return { state: { ...state, error: 'decode' }, ...discard };
      return { state: { ...state, preview: action.preview } };
    }
    case 'apply':
    case 'reset': {
      const target = action.type === 'reset' ? action.binding : state.preview && state.candidate;
      if (!target) return { state };
      const bindings = state.bindings.filter((binding) => !sameTarget(binding, target));
      if (action.type === 'apply') bindings.push(target);
      return { state: { ...clear, bindings }, ...released };
    }
  }
}

export interface Comfort {
  paused: boolean;
  motion: 'system' | 'reduced' | 'full';
  light: 'theme' | 'day' | 'dusk';
}

/** Read only the current fields. A legacy camera preference must never change the layout. */
export function restoreComfort(saved: unknown): Comfort {
  const source = saved && typeof saved === 'object' ? (saved as Partial<Comfort>) : {};
  return {
    motion: source.motion === 'reduced' || source.motion === 'full' ? source.motion : 'system',
    paused: source.paused === true,
    light: source.light === 'day' || source.light === 'dusk' ? source.light : 'theme',
  };
}
