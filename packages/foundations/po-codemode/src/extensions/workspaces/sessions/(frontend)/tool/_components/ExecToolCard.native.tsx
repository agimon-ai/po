import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CodeBlock,
  fontOf,
  LiveDuration,
  Markdown,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  ToolPathLink,
  ToolResultImage,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { scriptInspectorTab } from '../../_components/ScriptInspectorPanel.native';
import { ScriptStopButton } from '../../_components/ScriptStopButton.native';
import { activeRecentScripts, scriptStopUiState } from '../../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../../_lib/backgroundScriptsStore.native';
import {
  callArgsSummary,
  callErrorLine,
  execCalls,
  execCode,
  execErrorLine,
  execOutputFormat,
  execResultView,
  execState,
  execSummary,
  execToolName,
  readsAsDocument,
  returnSummary,
  runScriptToolName,
  type ExecCall,
  type ExecImage,
  type ExecState,
} from '../_lib/execToolView';

export type ExecToolCardProps = ToolMessageRenderProps & { defaultExpanded?: boolean };

/** Pictures and documents stay on screen whether or not their row is open: they are the point of the call. */
function Visuals({
  text,
  images,
  label,
  host,
}: {
  text: string;
  images: readonly ExecImage[];
  label: string;
  host: ToolMessageRenderProps;
}) {
  const t = useT();
  return (
    <>
      {readsAsDocument(text) ? <Markdown text={text} /> : null}
      {images.map((image, index) => (
        <ToolResultImage
          key={`${image.mimeType}-${String(index)}`}
          host={host}
          data={image.data}
          mimeType={image.mimeType}
          accessibilityLabel={t('codemode.ui.imageLabel', '{label} image {index}', { label, index: index + 1 })}
          resizeMode="contain"
          style={styles.image}
        />
      ))}
    </>
  );
}

/** Formats expanded exec output using Markdown, hashline-aware CodeBlock, or plain mono text. */
function ResultOutput({ text, testID }: { text: string; testID?: string }) {
  const format = execOutputFormat(text);
  if (format === 'markdown') {
    return (
      <View testID={testID}>
        <Markdown text={text} />
      </View>
    );
  }
  if (format === 'json') {
    return (
      <View testID={testID}>
        <CodeBlock text={text} language="json" />
      </View>
    );
  }
  if (format === 'hashline' || format === 'code') {
    return (
      <View testID={testID}>
        <CodeBlock text={text} />
      </View>
    );
  }
  return (
    <Text testID={testID} selectable style={[styles.mono, styles.text]}>
      {text}
    </Text>
  );
}
/** One call on the rail. Tapping it opens its whole args and result; its pictures and documents show either way. */
function CallRow({ call, host }: { call: ExecCall; host: ToolMessageRenderProps }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const view = execResultView(call.result ?? null);
  const text = view.lines.join('\n');
  const printed = text !== '' && (!call.ok || !readsAsDocument(text));
  const hasArgs = Object.keys(call.args).length > 0;
  const opens = hasArgs || printed || call.error !== undefined;
  return (
    <View testID="exec-call" style={styles.call}>
      <Pressable
        disabled={!opens}
        onPress={() => setOpen((value) => !value)}
        accessibilityRole={opens ? 'button' : undefined}
        accessibilityState={opens ? { expanded: open } : undefined}
        accessibilityHint={
          opens
            ? t('codemode.ui.showsTheWholeArgumentsAndResultLabel', 'Shows the whole arguments and result')
            : undefined
        }
        style={styles.press}
      >
        <View style={styles.argsLine}>
          <Text numberOfLines={1} style={[styles.mono, styles.name, styles.shrink]}>
            {call.name}
          </Text>
          {opens ? <Text style={[styles.sans, styles.dim, styles.keep]}>{open ? '\u2304' : '\u203a'}</Text> : null}
        </View>
        <View style={styles.argsLine}>
          <Text numberOfLines={1} style={[styles.mono, styles.args]}>
            {open ? '' : callArgsSummary(call.args)}
          </Text>
          <Text
            accessibilityLabel={call.ok ? t('codemode.ui.completed', 'completed') : t('codemode.ui.failed', 'failed')}
            style={[styles.sans, call.ok ? styles.ok : styles.error]}
          >
            {call.ok ? '\u2713' : '\u2717'}
          </Text>
          <Text style={[styles.sans, styles.dim]}>{t('codemode.ui.durationMs', '{ms} ms', { ms: call.ms })}</Text>
        </View>
      </Pressable>
      {open && hasArgs ? <CodeBlock text={JSON.stringify(call.args, null, 2)} language="json" /> : null}
      {open && printed ? <ResultOutput testID="exec-call-output" text={text} /> : null}
      {open && call.error !== undefined ? <Text style={[styles.sans, styles.error]}>{call.error}</Text> : null}
      {/* Why a call failed is the first thing to know, so its first line shows folded too. */}
      {!open && call.error !== undefined ? (
        <Text testID="exec-call-error" numberOfLines={1} style={[styles.sans, styles.error]}>
          {callErrorLine(call.error)}
        </Text>
      ) : null}
      <Visuals text={call.ok ? text : ''} images={view.images} label={call.name} host={host} />
    </View>
  );
}

/** The script's outcome as the rail's last leaf: one line while the card is folded, all of it once opened. */
function Returned({
  result,
  isError,
  stopped,
  expanded,
  host,
}: {
  result: ExecToolCardProps['result'];
  isError: boolean;
  /** Stopped on purpose: a person's choice, not a failure, so it reads quiet, never red. */
  stopped: boolean;
  expanded: boolean;
  host: ToolMessageRenderProps;
}) {
  const t = useT();
  const label = stopped
    ? t('codemode.ui.stoppedLabel', 'Stopped')
    : isError
      ? t('codemode.ui.errorLabel', 'Error')
      : t('codemode.ui.returnedLabel', 'Returned');
  const view = execResultView(result);
  const text = view.lines.join('\n');
  const document = !isError && readsAsDocument(text);
  const log = view.log;
  const logTab = log === undefined ? undefined : host.fileTabFor(log);
  return (
    <View testID={`tool-result-${execToolName}`} style={styles.leaf}>
      {view.lines.length === 0 ? (
        <Text style={[styles.sans, styles.dim]}>
          {isError
            ? t('codemode.ui.failedWithNoOutputLabel', 'Failed with no output.')
            : t('codemode.ui.returnedNothingLabel', 'Returned nothing.')}
        </Text>
      ) : document ? (
        <Text style={[styles.sans, styles.dim, styles.label]}>{label}</Text>
      ) : expanded ? (
        <View style={styles.stack}>
          <Text style={[styles.sans, styles.dim, styles.label]}>{label}</Text>
          {isError && !stopped ? (
            <Text selectable style={[styles.mono, styles.error]}>
              {text}
            </Text>
          ) : (
            <ResultOutput text={text} />
          )}
        </View>
      ) : (
        <View style={styles.argsLine}>
          <Text style={[styles.sans, styles.dim, styles.label]}>{label}</Text>
          <Text
            selectable
            numberOfLines={1}
            style={[styles.mono, styles.args, isError && !stopped ? styles.error : styles.text]}
          >
            {isError ? execErrorLine(result) : returnSummary(text)}
          </Text>
        </View>
      )}
      {log === undefined ? null : (
        <View style={styles.argsLine}>
          <Text style={[styles.sans, styles.dim, styles.keep]}>{t('codemode.ui.fullLogLabel', 'Full log')}</Text>
          <ToolPathLink
            path={log}
            style={styles.shrink}
            {...(logTab === undefined ? {} : { onOpen: () => host.openTransientTab(logTab) })}
          />
        </View>
      )}
      <Visuals
        text={isError ? '' : text}
        images={view.images}
        label={t('codemode.ui.scriptLabel', 'Script')}
        host={host}
      />
    </View>
  );
}

/** A call that went to the background: where the script is now, with Stop and Open inspector when eligible. */
function Detached({
  detached,
  name,
  stopping,
  retry,
  onStop,
  onOpenInspector,
}: {
  detached: NonNullable<ExecState['detached']>;
  name: string;
  stopping: boolean;
  retry: boolean;
  onStop: (() => void) | undefined;
  onOpenInspector: (() => void) | undefined;
}) {
  const t = useT();
  const script = detached.script;
  const recent = detached.recent;
  const note =
    script !== undefined
      ? script.status === 'reporting'
        ? t('codemode.ui.wrappingUpNote', 'Finished in the background, wrapping up.')
        : t('codemode.ui.runningInBackgroundNote', 'Running in the background.')
      : recent !== undefined
        ? recent.outcome === 'completed'
          ? t('codemode.ui.completedInBackgroundNote', 'Completed in the background.')
          : recent.outcome === 'stopped'
            ? t('codemode.ui.stoppedInBackgroundNote', 'Stopped in the background.')
            : recent.outcome === 'timed-out'
              ? t('codemode.ui.timedOutInBackgroundNote', 'Timed out in the background.')
              : recent.outcome === 'approval-pending'
                ? t('codemode.ui.approvalPendingInBackgroundNote', 'Waiting on approval in the background.')
                : recent.outcome === 'review-failed'
                  ? t('codemode.ui.reviewFailedInBackgroundNote', 'Failed review in the background.')
                  : recent.outcome === 'blocked'
                    ? t('codemode.ui.blockedInBackgroundNote', 'Blocked in the background.')
                    : t('codemode.ui.failedInBackgroundNote', 'Failed in the background.')
        : t('codemode.ui.movedToBackgroundNote', 'Moved to the background.');
  return (
    <View testID="exec-detached" style={styles.leaf}>
      <View style={styles.argsLine}>
        <Text style={[styles.sans, styles.dim, styles.shrink]}>{note}</Text>
        {script?.status === 'running' ? (
          <LiveDuration
            label={t('codemode.ui.up', 'up')}
            since={Date.parse(script.startedAt)}
            style={[styles.sans, styles.dim]}
          />
        ) : null}
        {onStop === undefined ? null : (
          <ScriptStopButton name={name} stopping={stopping} retry={retry} onStop={onStop} testID="exec-stop" />
        )}
      </View>
      {recent === undefined ? (
        <Text style={[styles.sans, styles.dim]}>
          {t('codemode.ui.resultArrivesLater', 'Its result comes as a separate message.')}
        </Text>
      ) : null}
      {onOpenInspector === undefined ? null : (
        <Button variant="outline" size="sm" testID="exec-open-inspector" onPress={onOpenInspector}>
          {t('codemode.ui.openInspectorLabel', 'Open inspector')}
        </Button>
      )}
    </View>
  );
}

/**
 * The exec tool's timeline item on native, as the web's ExecToolCard: the
 * calls the script made hang under it on a rail, each as the owning tool's own
 * card when one exists, with the outcome as the last leaf: what it returned,
 * or where a background script is now. Notes on blocked calls and approvals
 * stay visible. Opening the item shows the script itself, below the outcome.
 */
export function ExecToolCard(props: ExecToolCardProps) {
  const t = useT();
  const {
    args,
    result,
    running,
    isError,
    defaultExpanded = false,
    renderTool,
    sessionId,
    canInteract: rawCanInteract,
    toolName: rawToolName,
    fileTabFor,
    sendSessionFrame,
    openTransientTab,
  } = props;
  const canInteract = rawCanInteract === true;
  // exec and run_script share this card; each keeps its own name and test ids.
  const toolName = rawToolName === runScriptToolName ? runScriptToolName : execToolName;
  const subscribe = useCallback((listener: () => void) => {
    const subscription = backgroundScripts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const session = useSyncExternalStore(subscribe, () =>
    backgroundScripts.select(backgroundScripts.store.state, sessionId),
  );
  const recent = activeRecentScripts(session);
  const code = execCode(args);
  const summary = execSummary(args, t);
  const saved = execResultView(result).saved;
  const savedTab = saved === undefined ? undefined : fileTabFor(saved.path);
  const calls = execCalls(result?.details);
  const failed = calls.filter((call) => !call.ok).length;
  const settled = !running || result !== null;
  const state = execState(result, { running, isError, scripts: session.scripts, recent }, t);
  const detached = state.detached;
  const stopState = detached?.script ? scriptStopUiState(session, detached.script) : 'idle';
  const inspectable =
    sessionId !== null && (detached?.script?.inspectable === true || detached?.recent?.inspectable === true);
  return (
    <MessageItem
      tone={state.tone}
      expandable={code !== '' || isError || saved !== undefined}
      defaultExpanded={defaultExpanded}
    >
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName} {...(state.badge === undefined ? {} : { badge: state.badge })}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.text, styles.shrink]}>
                {summary}
              </Text>
              {calls.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.dim, styles.keep]}>
                  {calls.length === 1
                    ? t('codemode.ui.callCountOne', '{count} call', { count: calls.length })
                    : t('codemode.ui.callCount', '{count} calls', { count: calls.length })}
                  {failed > 0 ? (
                    <Text style={styles.error}>
                      {t('codemode.ui.failedCount', ', {count} failed', { count: failed })}
                    </Text>
                  ) : null}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {settled ? (
            <View
              accessibilityLabel={t('codemode.ui.scriptCallsLabel', 'Script calls')}
              style={calls.length > 0 ? styles.rail : styles.content}
            >
              {calls.map((call, index) => {
                const card =
                  call.tool === undefined || renderTool === undefined
                    ? null
                    : renderTool({
                        toolName: call.tool,
                        args: call.args,
                        result: call.result ?? null,
                        isError: !call.ok,
                      });
                // ponytail: as on the web, another tool's card folds as it likes, so its pictures are repeated
                // under it; drop this once cards keep pictures visible when folded.
                return card === null || card === undefined ? (
                  <CallRow key={`${String(index)}-${call.name}`} call={call} host={props} />
                ) : (
                  <View key={`${String(index)}-${call.name}`} style={styles.call}>
                    {card}
                    <Visuals
                      text=""
                      images={execResultView(call.result ?? null).images}
                      label={call.name}
                      host={props}
                    />
                  </View>
                );
              })}
              {state.notes.map((note) => (
                <Text key={note.text} testID="exec-note" style={[styles.sans, styles.note(note.tone)]}>
                  {note.text}
                </Text>
              ))}
              {/* A running script streams its finished calls; it has returned nothing yet. */}
              {running ? null : detached === undefined ? (
                <Returned
                  result={result}
                  isError={isError}
                  stopped={state.stopped === true}
                  expanded={expanded}
                  host={props}
                />
              ) : (
                <Detached
                  detached={detached}
                  name={summary}
                  stopping={stopState === 'stopping'}
                  retry={stopState === 'retry'}
                  onStop={
                    sessionId !== null && canInteract && detached.script?.status === 'running'
                      ? () => requestScriptStop(sendSessionFrame, sessionId, detached.id)
                      : undefined
                  }
                  onOpenInspector={
                    inspectable
                      ? () => openTransientTab(scriptInspectorTab({ id: detached.id, label: code || summary }))
                      : undefined
                  }
                />
              )}
            </View>
          ) : null}
          {/* The outcome leads; the script that produced it is one tap away. */}
          {expanded && (code !== '' || saved !== undefined) ? (
            <MessageItemBody style={styles.codeBody}>
              {code === '' ? null : <CodeBlock text={code} language="ts" />}
              {saved === undefined ? null : (
                <View testID="exec-saved" style={styles.argsLine}>
                  <Text style={[styles.sans, styles.dim, styles.keep]}>
                    {t('codemode.ui.savedAs', 'Saved as {id}', { id: saved.id })}
                  </Text>
                  <ToolPathLink
                    path={saved.path}
                    style={styles.shrink}
                    {...(savedTab === undefined ? {} : { onOpen: () => openTransientTab(savedTab) })}
                  />
                </View>
              )}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  shrink: { flexShrink: 1 },
  keep: { flexShrink: 0 },
  rail: {
    gap: theme.spacing(2),
    marginHorizontal: theme.spacing(2.5),
    marginBottom: theme.spacing(2.5),
    paddingLeft: theme.spacing(2),
    borderLeftWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  content: {
    gap: theme.spacing(2),
    marginHorizontal: theme.spacing(2.5),
    marginBottom: theme.spacing(2.5),
  },
  codeBody: {
    paddingHorizontal: theme.spacing(2.5),
    paddingVertical: theme.spacing(2.5),
  },
  // A row on the rail, not a card: the rail already groups the calls.
  call: { gap: theme.spacing(2) },
  // 44pt: the smallest comfortable touch target.
  press: { minHeight: 44, justifyContent: 'center', gap: theme.spacing(0.5), paddingVertical: theme.spacing(1) },
  argsLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  stack: { gap: theme.spacing(1) },
  leaf: { gap: theme.spacing(2) },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  name: { fontWeight: '600', color: theme.colors.text },
  args: { flex: 1, minWidth: 0, color: theme.colors.dim },
  label: { fontWeight: '600' },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  ok: { color: theme.colors.green },
  error: { color: theme.colors.red },
  note: (tone: 'accent' | 'info' | 'error') => ({
    color: tone === 'accent' ? theme.colors.magenta : tone === 'error' ? theme.colors.red : theme.colors.dim,
  }),
  image: {
    width: '100%',
    aspectRatio: 16 / 9,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors['border-soft'],
  },
}));
