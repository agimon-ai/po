import { t } from '@agimon-ai/po-core/native';
import type { McpAppFrameOptions } from '@agimon-ai/po-web-components/mcpAppHost';
import { splitHostId, transportForHost } from '@agimon-ai/po-web-dashboard/core';
import { Effect } from 'effect';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useRef, useState, type ComponentProps, type ComponentType, type RefAttributes } from 'react';
import { Alert, Platform, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { WebView } from 'react-native-webview';

import type { McpAppHostConfig } from '../../../scripts/mcpAppHost';
import { loadCloudHosts } from '../../services/cloudHosts';
import { loadHost } from '../../services/deviceTrust';
import { isolatedWebViewProps, useVisible } from './createRichActivityRenderers';
import {
  allowMcpAppNavigation,
  createMcpAppMessageGate,
  declaresFrameDomains,
  isMcpAppLink,
  MCP_APP_METHODS,
} from './mcpAppBridge';
import { McpAppChrome, type McpAppStatus } from './McpAppChrome';
import { mcpAppHostDocument, scriptValue } from './offlineDocuments';

type Handle = { injectJavaScript(script: string): void };
const AppWebView = WebView as ComponentType<ComponentProps<typeof WebView> & RefAttributes<Handle>>;
type Opened = McpAppFrameOptions['data'] & { leaseId: string; state: unknown };
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : t('native.mcpApp.failure', 'This App could not be displayed.');
}
function confirmLink(url: string): Promise<boolean> {
  return Effect.runPromise(
    Effect.callback<boolean>((resume) => {
      const resolve = (value: boolean) => resume(Effect.succeed(value));
      Alert.alert(
        t('native.mcpApp.linkConfirm', 'Open this external link?'),
        url,
        [
          { text: t('native.common.cancel', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
          { text: t('native.mcpApp.openLink', 'Open link'), onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    }),
  );
}
interface Mount {
  live: boolean;
  lease?: Opened;
  config?: McpAppHostConfig;
  gate?: ReturnType<typeof createMcpAppMessageGate>;
  timer?: ReturnType<typeof setTimeout>;
  invoke(method: string, input: Record<string, unknown>): Promise<unknown>;
  stop(status: McpAppStatus, error?: string): void;
  show(data: Opened, origin: string): void;
}

/** Host-owned App surface. Only RN holds the lease and the owning session's transport. */
export function McpAppView({ sessionId, toolCallId }: { sessionId: string; toolCallId: string }) {
  const visible = useVisible();
  const { rt } = useUnistyles();
  const theme = rt.themeName === 'dark' ? 'dark' : 'light';
  const themeRef = useRef<'light' | 'dark'>(theme);
  themeRef.current = theme;
  const web = useRef<Handle>(null);
  const mount = useRef<Mount | undefined>(undefined);
  const [status, setStatus] = useState<McpAppStatus>('loading');
  const [error, setError] = useState('');
  const [page, setPage] = useState<{ html: string; token: string }>();
  const [height, setHeight] = useState(320);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setPage(undefined);
    if (!visible) return;
    setStatus('loading');
    setError('');
    setHeight(320);
    const owner = splitHostId(sessionId);
    if (!owner) {
      setStatus('failure');
      setError(t('native.mcpApp.noOwner', 'This App requires an owning host.'));
      return;
    }
    const transport = transportForHost(owner.hostId);
    const invoke = (method: string, input: Record<string, unknown>) =>
      transport.invokeServerMethod({ mount: { scope: 'session', sessionId }, service: 'mcp.apps', method, input });
    const current: Mount = {
      live: true,
      invoke,
      stop(next, failure) {
        if (!current.live) return;
        current.live = false;
        current.gate?.dispose();
        clearTimeout(current.timer);
        setPage(undefined);
        setStatus(next);
        setError(failure ?? '');
        if (current.lease)
          void invoke('close', { leaseId: current.lease.leaseId }).catch((reason: unknown) => {
            if (mount.current === current)
              setError(t('native.mcpApp.closeFailed', 'Closing the App failed: {error}', { error: errorText(reason) }));
          });
      },
      show(data, hostOrigin) {
        if (!current.live) return;
        current.gate?.dispose();
        const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
        current.gate = createMcpAppMessageGate(token);
        // Explicit projection: leaseId and any future server-only fields never enter the document.
        const config: McpAppHostConfig = {
          token,
          platform: Platform.OS === 'ios' ? 'ios' : 'android',
          toolCallId,
          savedState: data.state,
          hostOrigin,
          theme: themeRef.current,
          locale: Intl.DateTimeFormat().resolvedOptions().locale,
          data: {
            html: data.html,
            protocol: data.protocol,
            resourceMeta: data.resourceMeta,
            args: data.args,
            result: data.result,
            tool: data.tool,
            readOnly: data.readOnly,
          },
        };
        current.config = config;
        setPage({ html: mcpAppHostDocument(config), token });
        clearTimeout(current.timer);
        current.timer = setTimeout(
          () => current.stop('failure', t('native.mcpApp.timeout', 'This App took too long to open.')),
          15000,
        );
      },
    };
    mount.current = current;
    current.timer = setTimeout(
      () => current.stop('failure', t('native.mcpApp.timeout', 'This App took too long to open.')),
      15000,
    );
    void (async () => {
      const host =
        (await loadHost(owner.hostId)) ?? (await loadCloudHosts()).find((candidate) => candidate.id === owner.hostId);
      if (!current.live) return;
      if (!host) throw new Error('The owning host is unavailable.');
      const opened = (await invoke('open', { toolCallId })) as Opened;
      if (!current.live) {
        await invoke('close', { leaseId: opened.leaseId });
        return;
      }
      current.lease = opened;
      current.show(opened, new URL(host.origin).origin);
    })().catch((reason: unknown) => {
      if (current.live) current.stop('failure', errorText(reason));
      else if (mount.current === current) setError(errorText(reason));
    });
    return () => {
      current.stop('closed');
      if (mount.current === current) mount.current = undefined;
    };
  }, [sessionId, toolCallId, visible, retry]);
  useEffect(() => {
    web.current?.injectJavaScript(`window.poMcpHost?.setTheme(${scriptValue(theme)});true;`);
  }, [theme]);
  const enable = async () => {
    const current = mount.current;
    if (!current?.live || !current.lease || !current.config || status !== 'readOnly') return;
    setStatus('enabling');
    setError('');
    const gate = current.gate;
    try {
      const result = (await current.invoke('activate', { leaseId: current.lease.leaseId })) as { readOnly: boolean };
      if (!current.live || current.gate !== gate) return;
      if (result.readOnly !== false) throw new Error('App interactions were not enabled.');
      current.lease = { ...current.lease, readOnly: false };
      current.show(current.lease, current.config.hostOrigin);
    } catch (reason) {
      if (current.live) {
        setStatus('readOnly');
        setError(errorText(reason));
      }
    }
  };
  const receive = (text: string) => {
    const current = mount.current;
    if (!current?.live || !current.gate || !current.lease || current.config?.token !== page?.token) return;
    const gate = current.gate;
    const { message, revoke } = gate.accept(text);
    if (revoke) {
      current.stop('failure', t('native.mcpApp.invalidRequest', 'This App sent an invalid request.'));
      return;
    }
    if (!message) return;
    switch (message.type) {
      case 'ready':
        clearTimeout(current.timer);
        setStatus(current.lease.readOnly ? 'readOnly' : 'enabled');
        return;
      case 'resize':
        setHeight(message.height);
        return;
      case 'unsupported':
        current.stop('unsupported');
        return;
      case 'revoked':
        current.stop('failure', t('native.mcpApp.revoked', 'App navigation was blocked. Reopen it to continue.'));
        return;
      case 'fail':
        current.stop('failure', message.message);
        return;
      case 'closed':
        current.stop('closed');
        return;
      case 'request': {
        const { id, method, input } = message;
        void (async () => {
          if (method === 'openLink') {
            const url = input.url;
            if (!isMcpAppLink(url) || !(await confirmLink(url))) throw new Error('Opening the link was declined.');
            if (!current.live || current.gate !== gate) throw new Error('App is closed.');
            await WebBrowser.openBrowserAsync(url);
            return {};
          }
          if (current.lease!.readOnly && (method === 'callTool' || method === 'followUp'))
            throw new Error('Enable interactions first.');
          const result = await current.invoke(MCP_APP_METHODS[method].slice('mcp.apps.'.length), {
            ...input,
            leaseId: current.lease!.leaseId,
          });
          if (method === 'setState' && current.live) current.lease!.state = input.state;
          if (method === 'close') {
            current.lease = undefined;
            current.stop('closed');
          }
          return result;
        })().then(
          (result) => {
            if (current.live && current.gate === gate && gate.finish(id))
              web.current?.injectJavaScript(`window.poMcpHost?.reply(${id},${scriptValue(result ?? null)});true;`);
          },
          (reason: unknown) => {
            if (current.live && current.gate === gate && gate.finish(id))
              web.current?.injectJavaScript(
                `window.poMcpHost?.reply(${id},null,${scriptValue(errorText(reason))});true;`,
              );
          },
        );
      }
    }
  };
  const stopFrame = (failure: string) => {
    if (mount.current?.config?.token === page?.token) mount.current?.stop('failure', failure);
  };
  return (
    <McpAppChrome
      status={visible ? status : 'closed'}
      error={error}
      enable={() => void enable()}
      reopen={() => setRetry((value) => value + 1)}
    >
      {visible && page ? (
        <View style={{ height }}>
          <AppWebView
            {...isolatedWebViewProps}
            key={page.token}
            ref={web}
            source={{ html: page.html }}
            javaScriptEnabled
            onMessage={(event) => receive(event.nativeEvent.data)}
            onShouldStartLoadWithRequest={(request) => {
              const current = mount.current;
              if (current?.config?.token !== page.token) return false;
              const allowed = allowMcpAppNavigation(
                request.url,
                request.isTopFrame !== false,
                Platform.OS === 'ios' ? 'ios' : 'android',
                declaresFrameDomains(current?.lease?.resourceMeta),
              );
              if (!allowed) current?.stop('failure', t('native.mcpApp.blocked', 'App navigation was blocked.'));
              return allowed;
            }}
            onLoadStart={(event) => {
              if (
                mount.current?.config?.token === page.token &&
                !['about:blank', 'about:srcdoc'].includes(event.nativeEvent.url)
              )
                mount.current?.stop('failure', t('native.mcpApp.blocked', 'App navigation was blocked.'));
            }}
            onOpenWindow={() => stopFrame(t('native.mcpApp.blocked', 'App navigation was blocked.'))}
            onError={(event) => stopFrame(event.nativeEvent.description)}
            onContentProcessDidTerminate={() =>
              stopFrame(t('native.mcpApp.processStopped', 'The App process stopped.'))
            }
            onRenderProcessGone={() => stopFrame(t('native.mcpApp.processStopped', 'The App process stopped.'))}
          />
        </View>
      ) : null}
    </McpAppChrome>
  );
}
