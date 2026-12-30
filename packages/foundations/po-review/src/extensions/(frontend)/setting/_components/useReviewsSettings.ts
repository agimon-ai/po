import { useEffect, useRef, useState } from 'react';

import type { ReviewSettingsChange, ReviewSettingsState } from '../../../../types/reviewSettings';
import type { loadModelTierSummaries, ReviewModelTierSummaries } from '../../_lib/modelTiers';
import { type Transport, reviewModels, reviewSettings } from '../../_lib/reviewSettings';
export interface PanelRequest {
  request: Transport;
  requestWithStepUp: Transport;
  workspaceId?: string;
}
export function useReviewsSettings(
  { request, requestWithStepUp, workspaceId }: PanelRequest,
  loadTiers?: typeof loadModelTierSummaries,
) {
  const [state, setState] = useState<ReviewSettingsState>();
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof reviewModels>>>();
  const [tiers, setTiers] = useState<ReviewModelTierSummaries>({});
  const [catalogError, setCatalogError] = useState(false);
  const [error, setError] = useState<'load' | 'save' | 'conflict' | 'unavailable'>();
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [revision, reload] = useState(0);
  const active = useRef<AbortController['signal'] | undefined>(undefined);
  const writing = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    active.current = signal;
    writing.current = false;
    setSaving(false);
    setStale(false);
    setError(undefined);
    setCatalogError(false);
    setState(undefined);
    setCatalog(undefined);
    setTiers({});
    void reviewSettings(request, workspaceId, signal).then(
      (next) => {
        if (signal.aborted || next === 'conflict') return;
        if (next === 'unavailable') setError('unavailable');
        else setState(next);
      },
      () => {
        if (!signal.aborted) setError('load');
      },
    );
    void loadTiers?.(request, signal).then((next) => {
      if (!signal.aborted) setTiers(next);
    });
    void refreshCatalog();
    return () => controller.abort();
  }, [request, workspaceId, revision, loadTiers]);
  async function refreshCatalog() {
    const signal = active.current;
    if (!signal || signal.aborted) return;
    setCatalog(undefined);
    setCatalogError(false);
    try {
      const next = await reviewModels(request, signal);
      if (!signal.aborted) {
        setCatalog(next);
        setCatalogError(false);
      }
    } catch {
      if (!signal.aborted) setCatalogError(true);
    }
  }
  // A failed follow-up GET must not unlock the revision rejected by the host.
  async function refreshConflict() {
    const signal = active.current;
    if (!signal || signal.aborted) return;
    try {
      const fresh = await reviewSettings(request, undefined, signal);
      if (!signal.aborted && fresh !== 'conflict' && fresh !== 'unavailable') {
        setState(fresh);
        setStale(false);
      }
    } catch {
      if (!signal.aborted) setStale(true);
    }
  }
  async function save(change: ReviewSettingsChange, expectedDraftPolicyRevision?: string) {
    const signal = active.current;
    if (!signal || signal.aborted || writing.current || !state?.writable || error === 'conflict') return;
    if (change.id === 'story' && (stale || workspaceId !== undefined || !expectedDraftPolicyRevision)) return;
    writing.current = true;
    setSaving(true);
    setError(undefined);
    try {
      const next = await reviewSettings(requestWithStepUp, workspaceId, signal, {
        expectedHash: state.hash,
        expectedDraftPolicyRevision,
        changes: [change],
      });
      if (!signal.aborted) {
        if (next === 'conflict' && expectedDraftPolicyRevision) {
          await refreshConflict();
          return 'conflict' as const;
        } else if (next === 'conflict') setError(next);
        else if (next === 'unavailable') setError('save');
        else {
          setState(next);
          return 'saved' as const;
        }
      }
    } catch (cause) {
      // Never expose the transport payload in the page or browser diagnostics.
      if (!signal.aborted) {
        setError('save');
        const kind = cause instanceof Error ? cause.name : 'unknown error';
        (globalThis as { reportError?: (cause: Error) => void }).reportError?.(
          new Error('Reviews save failed: ' + kind),
        );
      }
      return undefined;
    } finally {
      if (!signal.aborted) {
        writing.current = false;
        setSaving(false);
      }
    }
    return undefined;
  }
  return {
    request,
    state,
    catalog,
    tiers,
    catalogError,
    saving,
    error,
    save,
    refreshCatalog,
    stale,
    refreshConflict,
    onReload: () => {
      if (!writing.current) reload((n) => n + 1);
    },
  };
}
export type PanelState = ReturnType<typeof useReviewsSettings>;
