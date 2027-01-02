import type { AssistantActionRef } from '@agimon-ai/po-core/apiContracts';
import { t } from '@agimon-ai/po-core/web';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useMemo } from 'react';

import type { HomeRequestIntent } from '../lib/homeAttention';
import type { OrganizationChartSearch } from '../lib/orgChartDestination';
import { resolveOrgActionTarget } from '../lib/resolveOrgActionTarget';
import { announceStatusToast } from './inAppNoticeStore';
import { sessionsStore } from './sessionsStore';

declare module '@tanstack/react-router' {
  interface HistoryState {
    orgReview?: string;
    orgSelection?: OrganizationChartSearch;
  }
}

// History holds only a nonce. Back and Forward cannot replay a consumed request.
let pending: { nonce: string; intent: HomeRequestIntent } | undefined;

export function useOrgRequest() {
  const nonce = useRouterState({ select: (state) => state.location.state.orgReview });
  const props = useMemo(() => {
    if (!pending || pending.nonce !== nonce) return {};
    return {
      requestIntent: pending.intent,
      onRequestConsumed: () => {
        if (pending?.nonce === nonce) pending = undefined;
      },
    };
  }, [nonce]);
  return { nonce, props };
}

export function useOpenOrgAction(hostId: string) {
  const navigate = useNavigate();
  return (ref: AssistantActionRef) => {
    const target = resolveOrgActionTarget(hostId, ref, sessionsStore.state.byId);
    if (target.kind === 'unavailable') {
      announceStatusToast(t('webDashboard.orgChart.requestUnavailable', 'Request unavailable. Try again.'));
    } else if (target.kind === 'session') {
      void navigate({ to: '/session/$sessionId', params: { sessionId: target.sessionId } });
    } else if (target.kind === 'home') {
      pending = { nonce: crypto.randomUUID(), intent: target.intent };
      void navigate({ to: '/', search: {}, state: { orgReview: pending.nonce } });
    }
  };
}

/** Keep embedded selection on this history entry, including when Home opens Home. */
export function useChartSelection(host: string) {
  const navigate = useNavigate();
  const selection = useRouterState({ select: (state) => state.location.state.orgSelection });
  return [
    selection?.host === host ? selection : {},
    (next: OrganizationChartSearch) => {
      void navigate({
        replace: true,
        search: true,
        resetScroll: false,
        state: (previous) => ({ ...previous, orgSelection: { ...next, host } }),
      });
    },
  ] as const;
}
