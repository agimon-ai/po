import { useCallback, useEffect, useReducer } from 'react';

import type { PlanModeEntry, PlanModeDraft } from '../../../../types/planModes';
import type * as PlanModesApi from '../../_lib/planModesApi';
import type { PlanModesPlace, PlanModesRequest } from '../../_lib/planModesApi';
import {
  draftErrorsAfterChange,
  INITIAL_PLAN_MODES_PAGE,
  planModesListState,
  planModesPage,
  planModesSubmission,
} from '../../_lib/planModesPage';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

interface Transport {
  readonly request: PlanModesRequest;
  readonly requestWithStepUp: PlanModesRequest;
}

/**
 * The state behind both Plan modes pages, web and phone; the decisions live in `planModesPage`.
 * `place` must be stable (a constant or memoized); key the caller by it so a different repository
 * starts fresh.
 */
export function usePlanModes(
  { readPlanModes, removePlanMode, savePlanMode }: typeof PlanModesApi,
  { request, requestWithStepUp }: Transport,
  place: PlanModesPlace,
  t: Translate,
) {
  const [state, dispatch] = useReducer(planModesPage, INITIAL_PLAN_MODES_PAGE);

  const reload = useCallback(async () => {
    dispatch({ type: 'read', result: await readPlanModes(request, place) });
  }, [readPlanModes, request, place]);

  useEffect(() => {
    // Reading the person's config is the external sync; the state it sets arrives after the request.
    // oxlint-disable-next-line react/set-state-in-effect
    void reload();
  }, [reload]);

  const submit = async () => {
    const next = planModesSubmission(state, place.scope, t);
    if (next === undefined) return;
    if (next.kind === 'refused') return dispatch({ type: 'refused', errors: next.errors });
    dispatch({ type: 'sending' });
    const result =
      next.kind === 'remove'
        ? await removePlanMode(requestWithStepUp, place, next.id, next.hash)
        : await savePlanMode(requestWithStepUp, place, next.draft, next.hash);
    dispatch({ type: 'written', result });
  };

  return {
    ...state,
    ...planModesListState(state),
    modes: state.view?.modes,
    hidden: state.view?.hidden ?? [],
    add: () => dispatch({ type: 'open', dialog: { kind: 'add' } }),
    edit: (mode: PlanModeEntry) => dispatch({ type: 'open', dialog: { kind: 'edit', mode } }),
    remove: (mode: PlanModeEntry) => dispatch({ type: 'open', dialog: { kind: 'remove', mode } }),
    changeDraft: (draft: PlanModeDraft) =>
      dispatch({ type: 'draft', draft, errors: draftErrorsAfterChange(state, draft, t) }),
    submit: () => void submit(),
    close: () => dispatch({ type: 'close' }),
    /** After a conflict: show the fresh list and keep the draft; the next save presents the new hash. */
    reloadAfterConflict: () => {
      dispatch({ type: 'reloading' });
      void reload();
    },
    retry: () => void reload(),
  };
}
