import { t, useT } from '@agimon-ai/po-core/native';
import {
  HTML_INSPECT_LIMITS,
  htmlInspectRequest,
  parseHtmlInspectMessage,
  type StoryPreviewInspectHandle,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { Button, DownloadIcon, fontOf } from '@agimon-ai/po-native-components';
import { useIsFocused } from '@react-navigation/native';
import { Data, Effect } from 'effect';

class RichActivityFailure extends Data.TaggedError('RichActivityFailure')<{
  readonly error: Error;
}> {}
import { Directory, FileMode } from 'expo-file-system';
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentRef,
  type ComponentType,
  type RefAttributes,
} from 'react';
import { AppState, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { captureRef } from 'react-native-view-shot';
import { WebView } from 'react-native-webview';

import { TabHeaderContext } from '../tabHeader';
import { ImageViewer } from './ImageViewer';
import { isolatedContent, mediaByteLength, mediaDataUri } from './isolatedContent';
import { mediaDocument, scriptValue, terminalDocument } from './offlineDocuments';
import { followTerminal, terminalInput, terminalWriteAck, type TerminalRequest } from './terminalFollow';

export type RichActivityRenderers = Pick<
  WebPluginSlotProps,
  'renderStoryPreview' | 'renderFilePreview' | 'renderRunnerTerminal' | 'renderMediaPreview'
>;
type StoryRequest = Parameters<NonNullable<WebPluginSlotProps['renderStoryPreview']>>[0];
type MediaRequest = Parameters<NonNullable<WebPluginSlotProps['renderMediaPreview']>>[0];
// react-native-webview 14 types its ref as unknown, so name the one method the host calls.
type WebViewHandle = { injectJavaScript: (script: string) => void };
const HandleWebView = WebView as ComponentType<ComponentProps<typeof WebView> & RefAttributes<WebViewHandle>>;
const INSPECT_TIMEOUT_MS = 4000;
// The relay envelope adds the nonce and JSON quoting around a capped payload.
const INSPECT_ENVELOPE_CHARS = HTML_INSPECT_LIMITS.messageChars * 2 + 512;

function inspectNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function stale(): Error {
  return new Error('The story preview changed.');
}

/**
 * One generation of a live story preview's inspect bridge. Replies count only with this mount's
 * nonce, within the message cap, for an outstanding request, and never carry page-supplied pixels.
 * `dispose` rejects everything in flight and every later call.
 */
export function storyInspectSession(options: {
  nonce: string;
  inject: (script: string) => void;
  capture: () => Promise<string>;
  timeoutMs?: number;
}) {
  const timeoutMs = options.timeoutMs ?? INSPECT_TIMEOUT_MS;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void }>();
  let disposed = false;
  let nextId = 0;
  function bounded<T>(start: (id: number) => Promise<T> | void, signal?: AbortSignal): Promise<T> {
    if (disposed) return Promise.reject(stale());
    if (signal?.aborted) return Promise.reject(new Error('Inspect cancelled.'));
    const id = ++nextId;
    return Effect.runPromise(
      Effect.callback<T, RichActivityFailure>((resume) => {
        const settle = () => {
          clearTimeout(timer);
          pending.delete(id);
          signal?.removeEventListener('abort', abort);
        };
        const abort = () => {
          settle();
          resume(Effect.fail(new RichActivityFailure({ error: new Error('Inspect cancelled.') })));
        };
        const timer = setTimeout(() => {
          settle();
          resume(
            Effect.fail(new RichActivityFailure({ error: new Error('The story preview did not answer in time.') })),
          );
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            settle();
            resume(Effect.succeed(value as T));
          },
          reject: (reason) => {
            settle();
            resume(Effect.fail(new RichActivityFailure({ error: reason })));
          },
        });
        signal?.addEventListener('abort', abort, { once: true });
        let started: Promise<T> | void;
        try {
          started = start(id);
        } catch (reason) {
          pending.get(id)?.reject(new Error(message(reason)));
          return;
        }
        if (started)
          started.then(
            (value) => pending.get(id)?.resolve(value),
            (reason: unknown) => pending.get(id)?.reject(new Error(message(reason))),
          );
        return Effect.sync(() => {
          settle();
        });
      }),
    ).catch((error: unknown) => {
      throw error instanceof RichActivityFailure ? error.error : error;
    });
  }
  const handle: StoryPreviewInspectHandle = {
    inspect: (rect, signal) => {
      if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(finite))
        return Promise.reject(new Error('Invalid inspect area.'));
      return bounded((id) => {
        const request = htmlInspectRequest(id, rect, { captureImage: false });
        options.inject(`window.__poInspect&&window.__poInspect(${scriptValue(request)});true;`);
      }, signal);
    },
    capture: (signal) =>
      bounded(async () => {
        const data = await options.capture();
        mediaDataUri('image/png', data);
        return { data, mimeType: 'image/png' as const };
      }, signal),
  };
  return {
    handle,
    receive(raw: unknown): void {
      if (disposed || typeof raw !== 'string' || raw.length > INSPECT_ENVELOPE_CHARS) return;
      let envelope: unknown;
      try {
        envelope = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof envelope !== 'object' || envelope === null) return;
      const { nonce, payload } = envelope as { nonce?: unknown; payload?: unknown };
      if (nonce !== options.nonce || typeof payload !== 'string' || payload.length > HTML_INSPECT_LIMITS.messageChars)
        return;
      const reply = parseHtmlInspectMessage(payload, { allowImage: false });
      if (reply?.type !== 'inspected') return;
      pending.get(reply.id)?.resolve({
        view: reply.view,
        ...(reply.element ? { element: reply.element } : {}),
        ...(reply.quote ? { quote: reply.quote } : {}),
      });
    },
    dispose(): void {
      disposed = true;
      for (const entry of pending.values()) entry.reject(stale());
    },
  };
}

// originWhitelist '*' avoids WebView's automatic Linking/browser fallback. Every navigation is gated here.
export const isolatedWebViewProps = {
  originWhitelist: ['*'],
  onShouldStartLoadWithRequest: ({ url }: { url: string }) => url === 'about:blank' || url === 'about:srcdoc',
  incognito: true,
  cacheEnabled: false,
  sharedCookiesEnabled: false,
  thirdPartyCookiesEnabled: false,
  domStorageEnabled: false,
  allowFileAccess: false,
  allowFileAccessFromFileURLs: false,
  allowUniversalAccessFromFileURLs: false,
  mixedContentMode: 'never' as const,
  javaScriptCanOpenWindowsAutomatically: false,
  setSupportMultipleWindows: false,
};
function message(reason: unknown): string {
  return reason instanceof Error
    ? reason.message
    : t('native.richPreview.failed', 'This preview could not be displayed.');
}
export function useVisible(): boolean {
  const focused = useIsFocused();
  const [active, setActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => listener.remove();
  }, []);
  return focused && active;
}
function capturePng(surface: { current: ComponentRef<typeof View> | null }): Promise<string> {
  return captureRef(surface, { format: 'png', result: 'base64', quality: 1, handleGLSurfaceViewOnAndroid: true });
}
function HtmlPreview({ request, scripts }: { request: StoryRequest; scripts: boolean }) {
  const t = useT();
  const surface = useRef<ComponentRef<typeof View>>(null);
  const web = useRef<WebViewHandle>(null);
  const visible = useVisible();
  const [ready, setReady] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const inspectable = scripts && !!request.onInspectReady;
  // Per mount: the sandboxed child never sees it, so it cannot forge relay messages.
  const nonce = useMemo(() => (inspectable ? inspectNonce() : undefined), [inspectable]);
  const session = useRef<ReturnType<typeof storyInspectSession> | undefined>(undefined);
  // The host callback may change identity each render; the live handle follows the latest one.
  const onInspectReady = useRef(request.onInspectReady);
  useEffect(() => {
    onInspectReady.current = request.onInspectReady;
  });
  const content = useMemo(() => {
    try {
      return {
        html: isolatedContent(request.html, scripts, request.title, nonce ? { inspect: { nonce } } : undefined),
      };
    } catch (reason) {
      return { error: message(reason) };
    }
  }, [request.html, scripts, request.title, nonce]);
  useEffect(() => {
    generation.current++;
    setReady(false);
    setWorking(false);
    setError('');
    return () => {
      generation.current++;
    };
  }, [content, visible]);
  useEffect(() => {
    if (!nonce || !ready || !visible || !content.html) return;
    const current = storyInspectSession({
      nonce,
      inject: (script) => web.current?.injectJavaScript(script),
      capture: () => capturePng(surface),
    });
    session.current = current;
    onInspectReady.current?.(current.handle);
    return () => {
      current.dispose();
      if (session.current === current) session.current = undefined;
      onInspectReady.current?.(undefined);
    };
  }, [nonce, ready, visible, content]);
  const capture = async () => {
    if (!ready || !visible || working || !request.onCapture) return;
    const current = generation.current;
    setWorking(true);
    try {
      const data = await capturePng(surface);
      mediaDataUri('image/png', data);
      if (current === generation.current) request.onCapture({ data, mimeType: 'image/png' });
    } catch (reason) {
      if (current === generation.current) setError(message(reason));
    } finally {
      if (current === generation.current) setWorking(false);
    }
  };
  return (
    <View style={styles.root}>
      <View ref={surface} collapsable={false} style={styles.canvas}>
        {visible && content.html ? (
          <HandleWebView
            ref={web}
            {...isolatedWebViewProps}
            source={{ html: content.html }}
            javaScriptEnabled={scripts}
            style={styles.web}
            {...(nonce
              ? {
                  injectedJavaScriptForMainFrameOnly: true,
                  onMessage: (event: { nativeEvent: { data: string } }) =>
                    session.current?.receive(event.nativeEvent.data),
                }
              : {})}
            onLoad={() => setReady(true)}
            onError={(event) => {
              setReady(false);
              setError(event.nativeEvent.description);
            }}
          />
        ) : null}
      </View>
      {content.error || error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {content.error || error}
        </Text>
      ) : null}
      {scripts && request.onCapture ? (
        <View style={styles.footer}>
          <Button
            variant="outline"
            disabled={!ready || !visible}
            loading={working}
            onPress={() => {
              void capture();
            }}
          >
            {t('native.preview.capture', 'Capture preview')}
          </Button>
        </View>
      ) : null}
    </View>
  );
}
function RunnerTerminal({ request }: { request: TerminalRequest }) {
  const t = useT();
  const { theme } = useUnistyles();
  const visible = useVisible();
  const web = useRef<WebViewHandle>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const session = useMemo(() => `${Date.now()}-${Math.random().toString(36).slice(2)}`, [request.key, revision]);
  const html = useMemo(() => terminalDocument(session, theme), [session, theme]);
  const inputQueue = useRef(Promise.resolve());
  const pendingInput = useRef(0);
  const nextWriteId = useRef(0);
  const pendingOutput = useRef<{ id: number; complete(): void; cancel(): void } | undefined>(undefined);
  const inputGeneration = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    inputGeneration.current++;
    return () => {
      inputGeneration.current++;
    };
  }, [visible, html, request.write]);
  useEffect(() => {
    setReady(false);
  }, [html, visible]);
  useEffect(() => {
    if (!ready || !visible) return;
    web.current?.injectJavaScript('window.poTerminal.reset();true;');
    const stop = followTerminal(
      request,
      {
        reset: () => web.current?.injectJavaScript('window.poTerminal.reset();true;'),
        write: (chunk) =>
          Effect.runPromise(
            Effect.callback<void, RichActivityFailure>((resume) => {
              const id = ++nextWriteId.current;
              const timer = setTimeout(() => {
                pendingOutput.current = undefined;
                resume(Effect.fail(new RichActivityFailure({ error: new Error('Terminal rendering timed out.') })));
              }, 5000);
              pendingOutput.current = {
                id,
                complete: () => {
                  clearTimeout(timer);
                  pendingOutput.current = undefined;
                  resume(Effect.void);
                },
                cancel: () => {
                  clearTimeout(timer);
                  pendingOutput.current = undefined;
                  resume(Effect.fail(new RichActivityFailure({ error: new Error('Terminal rendering stopped.') })));
                },
              };
              web.current?.injectJavaScript(`window.poTerminal.write(${scriptValue(chunk)},${id});true;`);
              return Effect.sync(() => {
                clearTimeout(timer);
                if (pendingOutput.current?.id === id) pendingOutput.current = undefined;
              });
            }),
          ).catch((error: unknown) => {
            throw error instanceof RichActivityFailure ? error.error : error;
          }),
      },
      (reason) => setError(reason.message),
    );
    return () => {
      stop();
      pendingOutput.current?.cancel();
    };
  }, [request.read, request.key, ready, visible, html]);
  return (
    <View style={styles.root}>
      <View style={styles.terminal}>
        {visible ? (
          <HandleWebView
            ref={web}
            {...isolatedWebViewProps}
            source={{ html }}
            javaScriptEnabled
            style={styles.web}
            onLoad={() => setReady(true)}
            onError={(event) => {
              setReady(false);
              setError(event.nativeEvent.description);
            }}
            onMessage={(event) => {
              const output = pendingOutput.current;
              if (ready && visible && output && terminalWriteAck(event.nativeEvent.data, session, output.id)) {
                output.complete();
                return;
              }
              const text = terminalInput(event.nativeEvent.data, session);
              if (!text || !ready || !visible || pendingInput.current >= 8) return;
              pendingInput.current++;
              const current = inputGeneration.current;
              inputQueue.current = inputQueue.current
                .then(() => {
                  if (mounted.current && current === inputGeneration.current) return request.write(text);
                  return undefined;
                })
                .catch((reason: unknown) => {
                  if (mounted.current) setError(message(reason));
                })
                .finally(() => {
                  pendingInput.current--;
                });
            }}
          />
        ) : null}
      </View>
      {error ? (
        <View style={styles.footer}>
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
          <Button
            onPress={() => {
              setError('');
              setRevision((value) => value + 1);
            }}
          >
            {t('native.terminal.retry', 'Retry terminal')}
          </Button>
        </View>
      ) : null}
    </View>
  );
}
/** Still images the platform decodes itself; everything else plays in the isolated document. */
const RASTER_IMAGE = /^image\/(png|jpeg|gif|webp)$/u;

function mediaKind(mimeType: string): string {
  if (mimeType.startsWith('image/')) return t('native.richPreview.kind.image', 'Image');
  if (mimeType.startsWith('video/')) return t('native.richPreview.kind.video', 'Video');
  if (mimeType.startsWith('audio/')) return t('native.richPreview.kind.audio', 'Audio');
  return 'PDF';
}

function byteLabel(bytes: number): string {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.ceil(bytes / 1024)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function MediaPreview({ request }: { request: MediaRequest }) {
  const { theme } = useUnistyles();
  const visible = useVisible();
  const setTabHeader = useContext(TabHeaderContext);
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();
  const raster = RASTER_IMAGE.test(request.mimeType);
  const content = useMemo(() => {
    try {
      return raster
        ? { uri: mediaDataUri(request.mimeType, request.data) }
        : { html: mediaDocument(request.mimeType, request.data, theme) };
    } catch (reason) {
      return { error: message(reason) };
    }
  }, [raster, request.mimeType, request.data, theme]);
  const save = async () => {
    if (saving || content.error) return;
    setSaving(true);
    try {
      mediaDataUri(request.mimeType, request.data);
      const directory = await Directory.pickDirectoryAsync();
      const suffix = request.mimeType.split('/')[1];
      const name =
        (request.title ?? `preview.${suffix}`)
          .split(/[\\/]/)
          .pop()!
          .replace(/[^a-zA-Z0-9._ -]/g, '_')
          .slice(0, 120)
          .replace(/^\.+$/, '') || `preview.${suffix}`;
      const file = directory.createFile(name, request.mimeType);
      file.writeSync(request.data, { encoding: 'base64' });
      setStatus(t('native.richPreview.saved', 'Saved {name}.', { name }));
    } catch (reason) {
      setStatus(message(reason));
    } finally {
      setSaving(false);
    }
  };
  // The top bar's control outlives this render; it reaches the latest save through a ref synced after commit.
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  const subtitle = [
    mediaKind(request.mimeType),
    byteLabel(mediaByteLength(request.data)),
    ...(dimensions ? [`${dimensions.width} × ${dimensions.height}`] : []),
  ].join(' · ');
  // In a tab screen the save lives in the top bar, beside what the media is; elsewhere it stays below.
  useEffect(() => {
    if (!setTabHeader || content.error) return;
    setTabHeader({
      subtitle,
      action: (
        <Button
          variant="ghost"
          size="icon"
          loading={saving}
          accessibilityLabel={t('native.richPreview.download', 'Download')}
          onPress={() => {
            void saveRef.current();
          }}
        >
          {saving ? null : <DownloadIcon color="hi" />}
        </Button>
      ),
    });
  }, [setTabHeader, subtitle, saving, content.error]);
  return (
    <View style={raster ? styles.viewer : styles.root}>
      {content.uri ? (
        <ImageViewer
          uri={content.uri}
          label={request.title ?? t('native.richPreview.kind.image', 'Image')}
          onSize={setDimensions}
        />
      ) : (
        <View style={styles.canvas}>
          {visible && content.html ? (
            <WebView
              {...isolatedWebViewProps}
              source={{ html: content.html }}
              javaScriptEnabled
              allowsInlineMediaPlayback
              mediaPlaybackRequiresUserAction
              style={styles.web}
              onError={(event) => setStatus(event.nativeEvent.description)}
            />
          ) : null}
        </View>
      )}
      {content.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {content.error}
        </Text>
      ) : setTabHeader ? (
        status ? (
          <Text accessibilityLiveRegion="polite" style={[styles.meta, styles.status]}>
            {status}
          </Text>
        ) : null
      ) : (
        <View style={styles.footer}>
          <Button
            variant="outline"
            loading={saving}
            onPress={() => {
              void save();
            }}
          >
            {t('native.richPreview.saveMedia', 'Save media')}
          </Button>
          {status ? (
            <Text accessibilityRole="text" style={styles.meta}>
              {status}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

/** Host callbacks accept content only. Capture stays bound to the request's session-owned callback. */
export function createRichActivityRenderers(): RichActivityRenderers {
  return {
    renderStoryPreview: (request) => <HtmlPreview key={request.key} request={request} scripts />,
    renderFilePreview: (request) => <HtmlPreview key={request.key} request={request} scripts={false} />,
    renderRunnerTerminal: (request) => <RunnerTerminal key={request.key} request={request} />,
    renderMediaPreview: (request) => <MediaPreview key={request.key} request={request} />,
  };
}
const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, minHeight: 240, backgroundColor: theme.colors.bg },
  viewer: { flex: 1, minHeight: 240, backgroundColor: theme.colors.deep },
  status: { padding: theme.spacing(3), textAlign: 'center' },
  canvas: {
    flex: 1,
    overflow: 'hidden',
    margin: theme.spacing(4),
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  terminal: {
    flex: 1,
    overflow: 'hidden',
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
  },
  web: { flex: 1, backgroundColor: theme.colors.panel },
  footer: { padding: theme.spacing(4), paddingBottom: theme.spacing(8), gap: theme.spacing(2) },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.red,
    padding: theme.spacing(4),
  },
}));

/** Serial bounded export. The caller supplies bytes, never a remote URL. */
export const nativeSaveFile: NonNullable<WebPluginSlotProps['nativeSaveFile']> = async (request) => {
  if (!Number.isSafeInteger(request.size) || request.size < 0) throw new Error('Invalid file size.');
  // oxlint-disable-next-line no-control-regex -- Reject control bytes in user-picked filenames.
  if (!request.name || request.name.length > 120 || /[\\/\x00-\x1f]/u.test(request.name) || /^\.+$/u.test(request.name))
    throw new Error('Invalid filename.');
  const signal = request.signal ?? new AbortController().signal;
  if (signal.aborted) throw new Error('Download cancelled.');
  const directory = await Directory.pickDirectoryAsync();
  if (signal.aborted) throw new Error('Download cancelled.');
  if (directory.list().some((entry) => entry.name === request.name))
    throw new Error('A file with that name already exists.');
  const file = directory.createFile(request.name, request.mimeType);
  let handle: ReturnType<typeof file.open> | undefined;
  try {
    handle = file.open(FileMode.WriteOnly);
    for (let offset = 0; offset < request.size;) {
      if (signal.aborted) throw new Error('Download cancelled.');
      const count = Math.min(1024 * 1024, request.size - offset);
      const bytes = await request.read(offset, count, signal);
      if (signal.aborted) throw new Error('Download cancelled.');
      if (bytes.byteLength !== count) throw new Error('The file response is incomplete.');
      handle.writeBytesSync(bytes);
      offset += bytes.byteLength;
      if (handle.offset !== offset) throw new Error('The file write is incomplete.');
    }
    if (signal.aborted) throw new Error('Download cancelled.');
    handle.close();
    handle = undefined;
    if (file.size !== request.size) throw new Error('The saved file is incomplete.');
  } catch (error) {
    try {
      handle?.close();
    } finally {
      file.delete();
    }
    throw error;
  }
};
