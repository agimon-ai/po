import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { Badge, fontOf, MessageItemBody, MessageItemStatus } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  COMPUTER_ELEMENTS_PREVIEW,
  COMPUTER_LOGS_PREVIEW,
  COMPUTER_TOOL_COLLAPSED_LINES,
  type ComputerElementView,
  type ComputerFailureView,
  type ComputerObservationView,
  type ComputerResultView,
  type ComputerRunView,
  computerResultHidden,
  computerResultView,
} from '../_lib/computerToolView';

/** The parsed result, or none before the tool answers. */
export function computerResult(props: ToolMessageRenderProps): ComputerResultView | undefined {
  return props.result === null ? undefined : computerResultView(props.result.content);
}

/** Whether the card has rows to reveal: the header offers expand only then, and never on a failure. */
export function computerResultExpandable(props: ToolMessageRenderProps): boolean {
  const view = computerResult(props);
  return !props.isError && view !== undefined && computerResultHidden(view) > 0;
}

/**
 * The body the three computer tool cards share on native. The web cards print
 * the result's text; the tools answer in JSON, so this lays the parsed result
 * out instead: the window and its elements, a script's figures and logs, an
 * action's outcome. A preview shows while collapsed, as the web's first lines
 * do. A failure shows only its reason in red, with a quiet note of any actions
 * that already ran; the header's edge and outcome already say it failed.
 */
export function ComputerResultBody({ props, expanded }: { props: ToolMessageRenderProps; expanded: boolean }) {
  const t = useT();
  const { toolName, output, running, isError } = props;
  const view = computerResult(props);
  const testID = `tool-result-${toolName}`;
  if (isError) {
    const failure: ComputerFailureView =
      view?.kind === 'failure'
        ? view.failure
        : {
            reason: view?.kind === 'text' ? view.lines.join('\n') : output.trim(),
            outcomeUncertain: false,
          };
    return failure.reason.length === 0 ? null : (
      <MessageItemBody testID={testID}>
        <FailureBlock failure={failure} />
      </MessageItemBody>
    );
  }
  if (view === undefined) {
    return running ? (
      <MessageItemBody testID={testID}>
        <MessageItemStatus tone="running">{t('computerUse.ui.running', 'running')}</MessageItemStatus>
      </MessageItemBody>
    ) : null;
  }
  if (view.kind === 'text' && view.lines.length === 0) return null;
  return (
    <MessageItemBody testID={testID}>
      <View style={styles.stack}>
        {view.kind === 'observation' ? <ObservationBlock observation={view.observation} expanded={expanded} /> : null}
        {view.kind === 'run' ? <RunBlock run={view.run} expanded={expanded} /> : null}
        {view.kind === 'applied' ? (
          <Text style={[styles.sans, styles.text]}>{t('computerUse.ui.actionCompleted', 'Action completed.')}</Text>
        ) : null}
        {view.kind === 'launched' ? (
          <View style={styles.figure}>
            <Text numberOfLines={1} style={[styles.sans, styles.strong, styles.keep]}>
              {t('computerUse.ui.opened', 'Opened')} {view.applicationName}
            </Text>
            <Text numberOfLines={1} style={[styles.mono, styles.faint, styles.yield]}>
              {view.bundleId}
            </Text>
          </View>
        ) : null}
        {view.kind === 'text' ? <TextLines lines={view.lines} expanded={expanded} /> : null}
        {running ? (
          <MessageItemStatus tone="running">{t('computerUse.ui.running', 'running')}</MessageItemStatus>
        ) : null}
      </View>
    </MessageItemBody>
  );
}

function FailureBlock({ failure }: { failure: ComputerFailureView }) {
  const t = useT();
  const done = failure.completedActions;
  const note = [
    done === undefined
      ? ''
      : done === 1
        ? t('computerUse.ui.actionsRanOne', '{count} action already ran', { count: done })
        : t('computerUse.ui.actionsRan', '{count} actions already ran', { count: done }),
    failure.outcomeUncertain ? t('computerUse.ui.theLastOutcomeIsUncertain', 'the last outcome is uncertain') : '',
  ].filter(Boolean);
  return (
    <View style={styles.stack}>
      <Text selectable style={[styles.sans, styles.error]}>
        {failure.reason}
      </Text>
      {note.length > 0 ? <Text style={[styles.small, styles.faint]}>{note.join(', ')}.</Text> : null}
    </View>
  );
}

function WindowLine({ observation, lead }: { observation: ComputerObservationView; lead?: string }) {
  return (
    <View style={styles.figure}>
      <Text numberOfLines={1} style={[styles.sans, styles.strong, styles.keep]}>
        {lead === undefined ? '' : `${lead} `}
        {observation.applicationName}
      </Text>
      {observation.windowTitle.length > 0 ? (
        <Text numberOfLines={1} style={[styles.sans, styles.dim, styles.yield]}>
          {observation.windowTitle}
        </Text>
      ) : null}
    </View>
  );
}

function ElementRow({ element }: { element: ComputerElementView }) {
  const t = useT();
  // A secure field's role already says so (`secure text field`); the flag is named only when it does not.
  const secure = element.secure && !element.role.includes('secure');
  const traits = [
    element.role,
    element.enabled ? '' : t('computerUse.ui.disabled', 'disabled'),
    secure ? t('computerUse.ui.secure', 'secure') : '',
  ].filter(Boolean);
  return (
    <View style={styles.row} accessibilityLabel={`${element.label} ${traits.join(' ')} ${element.ref}`}>
      <Text numberOfLines={1} style={[styles.sans, element.enabled ? styles.text : styles.faint, styles.yield]}>
        {element.label.length > 0 ? element.label : element.role}
      </Text>
      <Text numberOfLines={1} style={[styles.small, styles.faint, styles.keep]}>
        {traits.join(' · ')}
      </Text>
      <Text numberOfLines={1} style={[styles.mono, styles.faint, styles.ref]}>
        {element.ref}
      </Text>
    </View>
  );
}

function ObservationBlock({ observation, expanded }: { observation: ComputerObservationView; expanded: boolean }) {
  const t = useT();
  const { elements } = observation;
  const shown = expanded ? elements : elements.slice(0, COMPUTER_ELEMENTS_PREVIEW);
  const hidden = elements.length - shown.length;
  return (
    <>
      <WindowLine observation={observation} />
      <View style={styles.chips}>
        <Badge size="xs">
          {elements.length === 1
            ? t('computerUse.ui.elementCountOne', '{count} element', { count: elements.length })
            : t('computerUse.ui.elementCount', '{count} elements', { count: elements.length })}
        </Badge>
        {observation.truncated ? (
          <Badge size="xs" tone="yellow">
            {observation.nextOffset === undefined
              ? t('computerUse.ui.moreNotShown', 'more not shown')
              : t('computerUse.ui.moreFromOffset', 'more from offset {offset}', { offset: observation.nextOffset })}
          </Badge>
        ) : null}
      </View>
      {shown.length > 0 ? (
        <View style={styles.list}>
          {shown.map((element) => (
            <ElementRow key={element.ref} element={element} />
          ))}
        </View>
      ) : null}
      {hidden > 0 ? (
        <MessageItemStatus expands>
          {hidden === 1
            ? t('computerUse.ui.moreElementsOne', '{count} more element', { count: hidden })
            : t('computerUse.ui.moreElements', '{count} more elements', { count: hidden })}
        </MessageItemStatus>
      ) : null}
      {observation.screenshotArtifact === undefined ? null : (
        <Text numberOfLines={2} style={[styles.small, styles.faint]}>
          {t('computerUse.ui.screenshotSaved', 'Screenshot saved to {path}', { path: observation.screenshotArtifact })}
        </Text>
      )}
    </>
  );
}

function RunBlock({ run, expanded }: { run: ComputerRunView; expanded: boolean }) {
  const t = useT();
  const figures = [
    run.actions === undefined
      ? ''
      : run.actions === 1
        ? t('computerUse.ui.actionCountOne', '{count} action', { count: run.actions })
        : t('computerUse.ui.actionCount', '{count} actions', { count: run.actions }),
    run.observations === undefined
      ? ''
      : run.observations === 1
        ? t('computerUse.ui.observationCountOne', '{count} observation', { count: run.observations })
        : t('computerUse.ui.observationCount', '{count} observations', { count: run.observations }),
    run.duration ?? '',
  ].filter(Boolean);
  const logs = expanded ? run.logs : run.logs.slice(0, COMPUTER_LOGS_PREVIEW);
  const hidden = run.logs.length - logs.length;
  return (
    <>
      {figures.length > 0 ? (
        <View style={styles.chips}>
          {figures.map((figure) => (
            <Badge key={figure} size="xs">
              {figure}
            </Badge>
          ))}
        </View>
      ) : null}
      {run.fields.length > 0 ? (
        <View style={styles.list}>
          {run.fields.map((field) => (
            <View key={field.key} style={styles.row}>
              <Text numberOfLines={1} style={[styles.small, styles.faint, styles.key]}>
                {field.key}
              </Text>
              <Text numberOfLines={1} selectable style={[styles.sans, styles.text, styles.yield]}>
                {field.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {logs.length > 0 ? (
        <View style={styles.list}>
          {logs.map((line, index) => (
            <Text key={`${String(index)}-${line}`} numberOfLines={1} selectable style={[styles.mono, styles.dim]}>
              {line}
            </Text>
          ))}
        </View>
      ) : null}
      {hidden > 0 ? (
        <MessageItemStatus expands>
          {hidden === 1
            ? t('computerUse.ui.moreLogLinesOne', '{count} more log line', { count: hidden })
            : t('computerUse.ui.moreLogLines', '{count} more log lines', { count: hidden })}
        </MessageItemStatus>
      ) : null}
      {run.observation === undefined ? null : (
        <WindowLine observation={run.observation} lead={t('computerUse.ui.endedOn', 'Ended on')} />
      )}
    </>
  );
}

function TextLines({ lines, expanded }: { lines: readonly string[]; expanded: boolean }) {
  const t = useT();
  const shown = expanded ? lines : lines.slice(0, COMPUTER_TOOL_COLLAPSED_LINES);
  const hidden = lines.length - shown.length;
  return (
    <>
      <View style={styles.list}>
        {shown.map((line, index) => (
          <Text key={`${String(index)}-${line}`} selectable style={[styles.sans, styles.dim]}>
            {line}
          </Text>
        ))}
      </View>
      {hidden > 0 ? (
        <MessageItemStatus expands>
          {hidden === 1
            ? t('computerUse.ui.moreLinesOne', '{count} more line', { count: hidden })
            : t('computerUse.ui.moreLines', '{count} more lines', { count: hidden })}
        </MessageItemStatus>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  stack: { gap: theme.spacing(2) },
  list: { gap: theme.spacing(1) },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1.5) },
  figure: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: theme.spacing(2),
    minWidth: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: theme.spacing(2),
    minWidth: 0,
  },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  strong: { color: theme.colors.text, fontWeight: theme.fontWeight.semibold },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  faint: { color: theme.colors.faint },
  error: { color: theme.colors.red },
  // The primary piece stays whole up to most of the row; the secondary detail truncates first.
  keep: { flexShrink: 0, maxWidth: '60%' },
  yield: { flexShrink: 1, minWidth: 0 },
  key: { flexShrink: 0, maxWidth: '40%' },
  ref: { flexShrink: 0, marginLeft: 'auto' },
}));
