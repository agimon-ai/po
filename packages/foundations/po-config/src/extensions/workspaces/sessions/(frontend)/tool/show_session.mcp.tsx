import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFields, McpToolFrame } from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import type { SessionView } from '../../../../../types/sessionView';

function sessionView(value: unknown): SessionView | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const data = value as Record<string, unknown>;
  if (
    typeof data.sessionId !== 'string' ||
    !data.sessionId ||
    typeof data.repositoryName !== 'string' ||
    typeof data.preset !== 'string' ||
    !Number.isSafeInteger(data.revision) ||
    (data.revision as number) < 0 ||
    (data.profile !== null && typeof data.profile !== 'string')
  )
    return undefined;
  if (
    !['domains', 'layers', 'modes'].every(
      (key) => Array.isArray(data[key]) && data[key].every((item: unknown) => typeof item === 'string'),
    )
  )
    return undefined;
  return data as unknown as SessionView;
}

function ShowSessionMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  const [refreshed, setRefreshed] = useState<PoMcpWidgetProps['result']>(null);
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const result = refreshed ?? props.result;
  const view = sessionView(result?.structuredContent);
  const original = sessionView(props.result?.structuredContent);
  const error =
    (refreshError
      ? t('config.mcp.refreshFailed', 'Refresh failed. Check the Po connection, then try again.')
      : undefined) ??
    (result?.isError
      ? t('config.mcp.loadFailed', 'Session could not be loaded. Check the Po connection.')
      : result && !view
        ? t('config.mcp.invalidSummary', 'The host returned an invalid session summary.')
        : view && original && view.sessionId !== original.sessionId
          ? t('config.mcp.sessionChanged', 'The session changed. Reopen this widget from the conversation.')
          : undefined);
  const refresh = async (): Promise<void> => {
    if (!props.refresh || busy) return;
    setBusy(true);
    setRefreshError(false);
    try {
      const next = await props.refresh();
      if (alive.current) setRefreshed(next);
    } catch {
      if (alive.current) setRefreshError(true);
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  return (
    <McpToolFrame
      {...props}
      result={result}
      title={t('config.mcp.sessionTitle', 'Po session')}
      error={error}
      phase={error ? 'error' : busy ? 'running' : props.phase}
    >
      <button
        type="button"
        disabled={!props.refresh || !props.result || busy || props.phase === 'cancelled'}
        onClick={() => {
          void refresh();
        }}
        className="rounded-md border border-po-border bg-po-panel px-3 py-2 text-base text-po-text focus-visible:outline disabled:opacity-50"
      >
        {t('config.mcp.refresh', 'Refresh')}
      </button>
      {view && !error ? (
        <McpToolFields
          fields={[
            [t('config.mcp.repository', 'Repository'), view.repositoryName],
            [t('config.mcp.session', 'Session'), view.sessionId],
            [t('config.mcp.revision', 'Revision'), view.revision],
            [t('config.mcp.profile', 'Profile'), view.profile ?? t('config.mcp.default', 'Default')],
            [t('config.mcp.preset', 'Preset'), view.preset],
            [t('config.mcp.domains', 'Domains'), view.domains.length ? view.domains : t('config.mcp.none', 'None')],
            [t('config.mcp.layers', 'Layers'), view.layers.length ? view.layers : t('config.mcp.none', 'None')],
            [t('config.mcp.modes', 'Modes'), view.modes.length ? view.modes : t('config.mcp.none', 'None')],
          ]}
        />
      ) : null}
    </McpToolFrame>
  );
}

export default defineMcpWidget(ShowSessionMcpWidget);
