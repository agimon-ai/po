import { t, useT } from '@agimon-ai/po-core/web';
import type { WebPluginRuntime } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { connectMcpAppFrame, supportsMcpAppSandbox } from '@agimon-ai/po-web-components/mcpAppHost';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useRef, useState } from 'react';

import { type McpAppOpenResult, mcpAppRuntime } from '../_lib/mcpAppRuntime';

const DEFAULT_HEIGHT = 320;

function currentTheme(): 'light' | 'dark' {
  const scheme = document.documentElement.style.colorScheme;
  if (scheme === 'light' || scheme === 'dark') return scheme;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** MCP Apps style variables read from the active Po semantic tokens, so an App paints in the host's theme. */
const STYLE_TOKENS: ReadonlyArray<readonly [string, string]> = [
  ['--color-background-primary', '--po-bg'],
  ['--color-background-secondary', '--po-panel'],
  ['--color-background-tertiary', '--po-rail'],
  ['--color-text-primary', '--po-hi'],
  ['--color-text-secondary', '--po-text'],
  ['--color-text-tertiary', '--po-dim'],
  ['--color-text-danger', '--po-red'],
  ['--color-text-success', '--po-green'],
  ['--color-text-warning', '--po-yellow'],
  ['--color-text-info', '--po-cyan'],
  ['--color-border-primary', '--po-border'],
  ['--color-border-secondary', '--po-border-soft'],
];

function currentStyleVariables(): Partial<Record<string, string>> {
  const computed = getComputedStyle(document.documentElement);
  const variables: Partial<Record<string, string>> = {};
  for (const [key, token] of STYLE_TOKENS) {
    const value = computed.getPropertyValue(token).trim();
    if (value) variables[key] = value;
  }
  return variables;
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : t('mcp.ui.appRequestFailed', 'The MCP App could not complete this request');
}

function invoke(runtime: WebPluginRuntime, sessionId: string, method: string, input: unknown): Promise<unknown> {
  return runtime.invokeServerMethod({ mount: { scope: 'session', sessionId }, service: 'mcp.apps', method, input });
}

async function openLink(value: unknown): Promise<Record<string, never>> {
  if (typeof value !== 'string') throw new Error(t('mcp.ui.invalidExternalLink', 'Invalid external link'));
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error(t('mcp.ui.onlyHttpsExternalLinks', 'Only HTTPS external links are supported'));
  if (!window.confirm(t('mcp.ui.confirmExternalLink', 'Open this external link?\n{url}', { url: url.href })))
    throw new Error(t('mcp.ui.externalLinkDeclined', 'Opening the link was declined'));
  const opened = window.open(url.href, '_blank', 'noopener,noreferrer');
  // noopener may deliberately return null, so it is not evidence of a blocked popup.
  if (opened !== null) opened.opener = null;
  return {};
}

interface FrameProps {
  runtime: WebPluginRuntime;
  sessionId: string;
  toolCallId: string;
  data: McpAppOpenResult;
  savedState: unknown;
  saveState: (state: unknown) => void;
  onClose: () => void;
}

function AppFrame({ runtime, sessionId, toolCallId, data, savedState, saveState, onClose }: FrameProps) {
  const t = useT();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [failure, setFailure] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [initialState] = useState(() => savedState);

  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null || frame.contentWindow === null) return;
    const host = connectMcpAppFrame(frame, {
      data,
      toolCallId,
      savedState: initialState,
      request: (method, input) => invoke(runtime, sessionId, method, { ...input, leaseId: data.leaseId }),
      openLink,
      theme: currentTheme(),
      styleVariables: currentStyleVariables(),
      locale: navigator.language,
      device: window.matchMedia('(pointer: coarse)').matches ? 'mobile' : 'desktop',
      hover: window.matchMedia('(hover: hover)').matches,
      touch: navigator.maxTouchPoints > 0,
      hostOrigin: location.origin,
      resize: setHeight,
      ready: () => setReady(true),
      fail: setFailure,
      close: onClose,
      saveState,
    });
    const observer = new MutationObserver(() => host.setTheme(currentTheme(), currentStyleVariables()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
    return () => {
      observer.disconnect();
      host.dispose();
    };
  }, [runtime, sessionId, toolCallId, data, initialState, saveState, onClose]);

  return (
    <div className="overflow-hidden rounded-md border border-po-border-soft" data-testid="mcp-inline-app">
      {failure !== null ? (
        <p role="alert" className="p-3 text-po-dim">
          {failure}
        </p>
      ) : null}
      {!ready && failure === null ? (
        <output className="p-3 text-po-faint">{t('mcp.ui.loadingMcpApp', 'Loading MCP App…')}</output>
      ) : null}
      <iframe
        ref={frameRef}
        title={t('mcp.ui.mcpApp', '{name} MCP App', { name: data.tool.name })}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
        className={failure !== null ? 'hidden' : 'block w-full border-0'}
        style={{ height }}
      />
    </div>
  );
}

export function McpInlineApp({ sessionId, toolCallId }: { sessionId: string | null; toolCallId: string }) {
  const t = useT();
  const runtime = useStore(mcpAppRuntime.store, (state) => mcpAppRuntime.select(state, sessionId).runtime);
  const [data, setData] = useState<McpAppOpenResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const [actionFailure, setActionFailure] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [widgetState, setWidgetState] = useState<unknown>(null);
  const saveState = useCallback((value: unknown) => setWidgetState(value), []);
  const close = useCallback(() => setClosed(true), []);
  const reopen = useCallback(() => {
    setClosed(false);
    setFailure(null);
    setActionFailure(null);
    setData(null);
    setAttempt((count) => count + 1);
  }, []);

  useEffect(() => {
    if (closed || runtime === null || sessionId === null || !supportsMcpAppSandbox(document)) return;
    let mounted = true;
    let leaseId: string | undefined;
    void invoke(runtime, sessionId, 'open', { toolCallId })
      .then((response) => {
        const opened = response as McpAppOpenResult;
        leaseId = opened.leaseId;
        if (!mounted) return invoke(runtime, sessionId, 'close', { leaseId });
        setWidgetState(opened.state);
        setData(opened);
        return undefined;
      })
      .catch((error: unknown) => {
        if (mounted) setFailure(errorText(error));
      });
    return () => {
      mounted = false;
      if (leaseId !== undefined) {
        void invoke(runtime, sessionId, 'close', { leaseId }).catch(() => undefined);
      }
    };
  }, [runtime, sessionId, toolCallId, closed, attempt]);

  if (closed)
    return (
      <div className="flex flex-wrap items-center gap-2 text-po-dim">
        <p>
          {t('mcp.ui.mcpAppClosedExpandTheCardToViewThe', 'MCP App closed. Expand the card to view the tool result.')}
        </p>
        <Button type="button" variant="outline" size="xs" onClick={reopen}>
          {t('mcp.ui.reopenApp', 'Reopen App')}
        </Button>
      </div>
    );
  if (!supportsMcpAppSandbox(document))
    return (
      <p className="text-po-dim">
        {t(
          'mcp.ui.thisBrowserCannotSecurelyDisplayMcpAppsExpandThe',
          'This browser cannot securely display MCP Apps. Expand the card to view the tool result.',
        )}
      </p>
    );
  if (failure !== null)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-po-dim">
        <p>{t('mcp.ui.mcpAppUnavailableWithReason', 'MCP App unavailable: {reason}', { reason: failure })}</p>
        <Button type="button" variant="outline" size="xs" onClick={reopen}>
          {t('mcp.ui.reopenApp', 'Reopen App')}
        </Button>
      </div>
    );
  if (runtime === null || sessionId === null)
    return (
      <p className="text-po-dim">
        {t(
          'mcp.ui.theInteractiveMcpAppIsUnavailableInThisView',
          'The interactive MCP App is unavailable in this view. Expand the card to view the tool result.',
        )}
      </p>
    );
  if (data === null) return <output className="text-po-dim">{t('mcp.ui.loadingMcpApp', 'Loading MCP App…')}</output>;

  const activate = (): void => {
    setActivating(true);
    setActionFailure(null);
    void invoke(runtime, sessionId, 'activate', { leaseId: data.leaseId })
      .then(() => {
        setData({ ...data, readOnly: false });
      })
      .catch((error: unknown) => setActionFailure(errorText(error)))
      .finally(() => setActivating(false));
  };
  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex items-center justify-between gap-2 text-po-dim">
        <span>
          {data.readOnly
            ? t('mcp.ui.readOnlyMcpApp', 'Read-only MCP App')
            : t('mcp.ui.mcpAppInteractionsEnabled', 'Interactions enabled. Tool calls still ask.')}
        </span>
        {data.readOnly ? (
          <Button type="button" variant="outline" size="xs" disabled={activating} onClick={activate}>
            {activating ? t('mcp.ui.enabling', 'Enabling…') : t('mcp.ui.enableInteractions', 'Enable interactions')}
          </Button>
        ) : null}
      </div>
      {actionFailure !== null ? (
        <p role="alert" className="text-po-dim">
          {actionFailure}
        </p>
      ) : null}
      <AppFrame
        key={`${data.leaseId}-${String(data.readOnly)}`}
        runtime={runtime}
        sessionId={sessionId}
        toolCallId={toolCallId}
        data={data}
        savedState={widgetState}
        saveState={saveState}
        onClose={close}
      />
    </div>
  );
}
