import { useT } from '@agimon-ai/po-core/web';
import { Badge } from '@agimon-ai/po-web-components';
import { Link, useRouter } from '@tanstack/react-router';
import {
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithRef,
  type MouseEvent,
} from 'react';

import { getWorkspaceCoordination } from '../lib/hubApi';
import { organizationNavigation } from '../lib/organizationNavigation';
import { pendingCoordinationReviews, type OrgChartSelection } from '../lib/orgChartModel';
import {
  chartAddress,
  coordinationHostId,
  CoordinationHostInventory,
  useCoordinationHosts,
} from '../stores/coordinationStore';
import { OrganizationBindings } from '../stores/organizationBindingsStore';

function LiveCoordinationStatus() {
  const t = useT();
  const hosts = useCoordinationHosts();
  const reviews = hosts.reduce((count, host) => count + pendingCoordinationReviews(host).length, 0);
  const paused = hosts.reduce(
    (count, host) =>
      count +
      (host.coverage === 'live'
        ? (host.coordination?.workspaces.filter(({ reporting }) => reporting.status === 'suspended').length ?? 0)
        : 0),
    0,
  );
  return reviews + paused === 0 ? null : (
    <Badge className={`ml-auto ${reviews > 0 ? 'text-po-magenta' : 'text-po-yellow'}`}>
      <span aria-hidden>{reviews + paused}</span>
      <span className="sr-only">
        {t('webDashboard.orgChart.statusCount', 'Reviews: {reviews}. Paused reporting links: {paused}.', {
          reviews,
          paused,
        })}
      </span>
    </Badge>
  );
}

export function OrganizationChartStatus() {
  return useContext(CoordinationHostInventory) === undefined ? null : <LiveCoordinationStatus />;
}

function useChartHistory() {
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  const historyKey = useSyncExternalStore(
    (listener) => router?.history.subscribe(listener) ?? (() => undefined),
    () => router?.history.location.state.__TSR_key,
    () => undefined,
  );
  return { router, historyKey };
}

function plainClick(event: MouseEvent<HTMLAnchorElement>) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

// Only the originating history entry can resume a removal, even across rail remounts.
const removalOrigins = new WeakMap<ReturnType<typeof useRouter>, { key: string; host: string; id: string }>();

export function useChartRemovalReturn(id: string) {
  const { router, historyKey } = useChartHistory();
  const address = chartAddress(id);
  const { host, workspace } = address;
  const [status, setStatus] = useState<'checking' | 'blocked' | 'unavailable' | 'ready'>();
  useEffect(() => {
    setStatus(undefined);
    if (!router) return;
    const origin = removalOrigins.get(router);
    if (!origin || origin.key !== historyKey || origin.id !== id || origin.host !== host) return;
    const controller = new AbortController();
    setStatus('checking');
    const refresh = async () => {
      const read = await getWorkspaceCoordination(coordinationHostId(host), controller.signal).catch(() => undefined);
      if (
        controller.signal.aborted ||
        removalOrigins.get(router) !== origin ||
        router.history.location.state.__TSR_key !== historyKey
      )
        return;
      removalOrigins.delete(router);
      if (
        chartAddress(id).host !== host ||
        read?.coverage !== 'live' ||
        !read.coordination.workspaces.some((row) => row.id === workspace && row.available)
      ) {
        setStatus('unavailable');
      } else {
        setStatus(
          read.coordination.reviews.some((row) => row.coordinatorWorkspaceId === workspace) ? 'blocked' : 'ready',
        );
      }
    };
    void refresh();
    return () => controller.abort();
  }, [router, historyKey, host, id, workspace]);
  const cancel = () => {
    const origin = router && removalOrigins.get(router);
    if (router && origin && origin.key === historyKey && origin.host === host && origin.id === id)
      removalOrigins.delete(router);
    setStatus(undefined);
  };
  const remember = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!router || !historyKey || !plainClick(event)) return false;
    setStatus(undefined);
    removalOrigins.set(router, { key: historyKey, host, id });
    return true;
  };
  return { address, status, remember, cancel };
}

// Keep the originating focus target for each recent history entry across route remounts.
const returnTargets = new Map<string, string>();

export function useChartReturnFocus(
  target: string,
  enabled = true,
  forwardedRef?: ComponentPropsWithRef<'a'>['ref'],
): {
  router: ReturnType<typeof useRouter> | null;
  ref: (anchor: HTMLAnchorElement | null) => void | (() => void);
  remember: (event: MouseEvent<HTMLAnchorElement>) => void;
} {
  const { router, historyKey } = useChartHistory();
  const ref = useCallback(
    (anchor: HTMLAnchorElement | null) => {
      const cleanup = typeof forwardedRef === 'function' ? forwardedRef(anchor) : undefined;
      if (forwardedRef && typeof forwardedRef !== 'function') forwardedRef.current = anchor;
      if (anchor && enabled && historyKey !== undefined && returnTargets.get(historyKey) === target) {
        returnTargets.delete(historyKey);
        anchor.focus({ preventScroll: true });
      }
      if (!cleanup) return undefined;
      return () => {
        cleanup();
      };
    },
    [enabled, forwardedRef, historyKey, target],
  );
  const remember = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!enabled || historyKey === undefined || !plainClick(event)) return;
    returnTargets.delete(historyKey);
    returnTargets.set(historyKey, target);
    const oldest = returnTargets.keys().next().value;
    if (returnTargets.size > 20 && oldest !== undefined) returnTargets.delete(oldest);
  };
  return { router, ref, remember };
}

export function OrganizationChartLink({
  search,
  restoreFocus,
  onClick,
  ref: forwardedRef,
  ...props
}: ComponentPropsWithRef<'a'> & {
  search?: OrgChartSelection;
  restoreFocus?: boolean;
}) {
  const target = organizationNavigation(search ?? {}, useContext(OrganizationBindings) ?? []);
  const params = new URLSearchParams();
  if (search) for (const [key, value] of Object.entries(search)) if (value !== undefined) params.set(key, value);
  const href = params.size === 0 ? '/org-chart' : `/org-chart?${params.toString()}`;
  const { router, ref, remember } = useChartReturnFocus(href, restoreFocus === true, forwardedRef);
  if (router == null) return <a {...props} ref={ref} href={href} onClick={onClick} />;
  return (
    <Link
      {...props}
      ref={ref}
      {...target}
      activeOptions={{ exact: true, includeSearch: false }}
      onClick={(event) => {
        onClick?.(event);
        remember(event);
      }}
    />
  );
}
