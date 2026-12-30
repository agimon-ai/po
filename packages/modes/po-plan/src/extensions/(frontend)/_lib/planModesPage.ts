import type {
  PlanModeDraft,
  PlanModeDraftErrors,
  PlanModeEntry,
  PlanModeScope,
  PlanModesView,
  PlanModesWrite,
} from '../../../types/planModes';
import { draftOf, EMPTY_PLAN_MODE_DRAFT, layerHash, planModeDraftErrors } from './planModeDraft';
import type { PlanModesResult } from './planModesApi';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

export type PlanModesDialog =
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly mode: PlanModeEntry }
  | { readonly kind: 'remove'; readonly mode: PlanModeEntry };

/** Everything a Plan modes page shows, web or phone. */
export interface PlanModesPageState {
  readonly view?: PlanModesView;
  readonly readFailed: boolean;
  readonly dialog?: PlanModesDialog;
  readonly draft: PlanModeDraft;
  readonly errors: PlanModeDraftErrors;
  readonly conflict: boolean;
  readonly failed: boolean;
  readonly busy: boolean;
}

export const INITIAL_PLAN_MODES_PAGE: PlanModesPageState = {
  readFailed: false,
  draft: EMPTY_PLAN_MODE_DRAFT,
  errors: {},
  conflict: false,
  failed: false,
  busy: false,
};

export type PlanModesPageAction =
  | { readonly type: 'read'; readonly result: PlanModesResult<PlanModesView> }
  | { readonly type: 'open'; readonly dialog: PlanModesDialog }
  | { readonly type: 'draft'; readonly draft: PlanModeDraft; readonly errors?: PlanModeDraftErrors }
  | { readonly type: 'refused'; readonly errors: PlanModeDraftErrors }
  | { readonly type: 'sending' }
  | { readonly type: 'written'; readonly result: PlanModesResult<PlanModesWrite> }
  | { readonly type: 'close' }
  | { readonly type: 'reloading' };

const QUIET = { errors: {}, conflict: false, failed: false } as const;

/** Every failed write keeps the draft and the dialog; only success closes it. */
export function planModesPage(state: PlanModesPageState, action: PlanModesPageAction): PlanModesPageState {
  switch (action.type) {
    case 'read':
      return action.result.ok
        ? { ...state, view: action.result.value, readFailed: false }
        : { ...state, readFailed: true };
    case 'open':
      return {
        ...state,
        ...QUIET,
        dialog: action.dialog,
        draft:
          action.dialog.kind === 'add'
            ? EMPTY_PLAN_MODE_DRAFT
            : action.dialog.kind === 'edit'
              ? draftOf(action.dialog.mode)
              : state.draft,
      };
    case 'draft':
      return { ...state, draft: action.draft, errors: action.errors ?? state.errors };
    case 'refused':
      return { ...state, errors: action.errors };
    case 'sending':
      return { ...state, ...QUIET, busy: true };
    case 'written': {
      const { result } = action;
      const done = { ...state, busy: false };
      if (result.ok) return { ...done, view: result.value.view, readFailed: false, dialog: undefined };
      if (result.kind === 'conflict')
        return { ...done, conflict: true, ...(result.view ? { view: result.view, readFailed: false } : {}) };
      // The server's fix belongs beside the id; a refused removal has no field, so it reads as failed.
      if (result.kind === 'invalid' && state.dialog?.kind !== 'remove')
        return { ...done, errors: { id: result.error } };
      return { ...done, failed: true };
    }
    case 'close':
      return state.busy ? state : { ...state, dialog: undefined };
    case 'reloading':
      return { ...state, conflict: false };
  }
}

/** Nothing read yet, or showing the last good list because a reread or a file read failed. */
export function planModesListState(state: PlanModesPageState): { loadFailed: boolean; stale: boolean } {
  return {
    loadFailed: state.readFailed && state.view === undefined,
    stale: state.view !== undefined && (state.readFailed || state.view.error !== undefined),
  };
}

/** Live field checks once a save was refused; quiet while the person types a first draft. */
export function draftErrorsAfterChange(
  state: PlanModesPageState,
  draft: PlanModeDraft,
  t: Translate,
): PlanModeDraftErrors | undefined {
  if (Object.keys(state.errors).length === 0 || state.dialog === undefined || state.dialog.kind === 'remove')
    return undefined;
  return planModeDraftErrors(draft, t, state.dialog.kind === 'edit');
}

export type PlanModesSubmission =
  | { readonly kind: 'refused'; readonly errors: PlanModeDraftErrors }
  | { readonly kind: 'save'; readonly draft: PlanModeDraft; readonly hash: string }
  | { readonly kind: 'remove'; readonly id: string; readonly hash: string };

/** What the open dialog sends, presenting the hash of the file this page edits. Nothing while busy. */
export function planModesSubmission(
  state: PlanModesPageState,
  scope: PlanModeScope,
  t: Translate,
): PlanModesSubmission | undefined {
  const { dialog, view } = state;
  if (dialog === undefined || view === undefined || state.busy) return undefined;
  const hash = layerHash(view, scope);
  if (dialog.kind === 'remove') return { kind: 'remove', id: dialog.mode.id, hash };
  const errors = planModeDraftErrors(state.draft, t, dialog.kind === 'edit');
  return Object.keys(errors).length > 0 ? { kind: 'refused', errors } : { kind: 'save', draft: state.draft, hash };
}
