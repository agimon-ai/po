import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  CheckIcon,
  collapseLines,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  SectionLabel,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  HELP_LIST_LIMIT,
  HELP_PREVIEW_LINES,
  type HelpCapabilityRow,
  helpFigures,
  helpHasDetail,
  helpHeadline,
  helpOutputLines,
  helpStateNote,
  type HelpStatusView,
  helpToolView,
  type SetupReportView,
} from '../_lib/helpStatusView';

/** The web card's summary, kept while there is no report to summarise. */

/**
 * The help_status and diagnose_setup timeline item on native. The web card
 * prints the tool's JSON as lines; here the report is laid out instead: the
 * outcome in the header, key figures in the body, and the lists on expand.
 * Output that does not parse keeps the web card's raw lines. A failed call
 * shows only its reason in red; the header carries the failure.
 */
export function HelpStatusCard({ toolName, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const tone = toolTone({ running, isError });
  const view = running || isError ? null : helpToolView(output);
  if (view !== null && view.kind !== 'text') return <ReportCard toolName={toolName} tone={tone} view={view} />;
  const lines = view?.lines ?? helpOutputLines(output);
  if (isError) {
    return (
      <MessageItem tone={tone}>
        <MessageItemHeader title={toolName}>{t('help.ui.helpDiagnostics', 'Help diagnostics')}</MessageItemHeader>
        {lines.length > 0 ? (
          <MessageItemBody>
            <Text selectable style={[styles.sans, styles.error]}>
              {lines.join('\n')}
            </Text>
          </MessageItemBody>
        ) : null}
      </MessageItem>
    );
  }
  return (
    <MessageItem tone={tone} expandable={lines.length > HELP_PREVIEW_LINES}>
      {({ expanded }) => {
        const shown = collapseLines(lines, HELP_PREVIEW_LINES, expanded);
        return (
          <>
            <MessageItemHeader title={toolName}>{t('help.ui.helpDiagnostics', 'Help diagnostics')}</MessageItemHeader>
            {shown.shown.length > 0 || running ? (
              <MessageItemBody>
                {shown.shown.map((line, index) => (
                  <Text key={`${String(index)}-${line}`} selectable style={[styles.sans, styles.text]}>
                    {line}
                  </Text>
                ))}
                {shown.hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('help.ui.moreLines', '{count} more lines', { count: shown.hidden })}
                  </MessageItemStatus>
                ) : null}
                {running ? (
                  <MessageItemStatus tone="running">
                    {t('help.ui.inspectingThisSession', 'Inspecting this session')}
                  </MessageItemStatus>
                ) : null}
              </MessageItemBody>
            ) : null}
          </>
        );
      }}
    </MessageItem>
  );
}

function ReportCard({
  toolName,
  tone,
  view,
}: {
  toolName: string;
  tone: ReturnType<typeof toolTone>;
  view: HelpStatusView | SetupReportView;
}) {
  const t = useT();
  const figures = helpFigures(view, t);
  const note = view.kind === 'status' ? helpStateNote(view, t) : undefined;
  return (
    <MessageItem tone={tone} expandable={helpHasDetail(view)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                {helpHeadline(view, t)}
              </Text>
            </View>
          </MessageItemHeader>
          <MessageItemBody testID={`tool-result-${toolName}`} style={styles.body}>
            {note !== undefined ? <Text style={[styles.small, styles.dim]}>{note}</Text> : null}
            {figures.length > 0 ? (
              <View style={styles.figures}>
                {figures.map((figure) => (
                  <View key={figure.label} style={styles.figure}>
                    <Text numberOfLines={1} style={[styles.small, styles.dim]}>
                      {figure.label}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.value,
                        figure.tone === 'error' ? styles.error : figure.tone === 'warning' ? styles.warning : styles.hi,
                      ]}
                    >
                      {figure.value}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
            {expanded ? view.kind === 'status' ? <StatusDetail view={view} /> : <SetupDetail view={view} /> : null}
          </MessageItemBody>
        </>
      )}
    </MessageItem>
  );
}

function StatusDetail({ view }: { view: HelpStatusView }) {
  const t = useT();
  return (
    <>
      {view.packages.length > 0 ? (
        <View style={styles.section}>
          <SectionLabel>{t('help.ui.failedPackages', 'Failed packages')}</SectionLabel>
          {view.packages.map((entry, index) => (
            <View key={`${entry.packageName}-${String(index)}`} style={styles.entry}>
              <View style={styles.row}>
                <Text numberOfLines={1} style={[styles.mono, styles.text, styles.name]}>
                  {entry.packageName}
                </Text>
                {entry.stage !== undefined ? (
                  <Text numberOfLines={1} style={[styles.small, styles.faint, styles.trail]}>
                    {entry.stage}
                    {entry.scope !== undefined ? ` · ${entry.scope}` : ''}
                  </Text>
                ) : null}
              </View>
              {entry.reason !== undefined ? (
                <Text selectable style={[styles.small, styles.error]}>
                  {entry.reason}
                </Text>
              ) : null}
              {entry.previous !== undefined ? (
                <Text style={[styles.small, styles.faint]}>
                  {t('help.ui.previousBuild', 'Previous build {build}', { build: entry.previous })}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      {view.diagnostics.length > 0 ? (
        <View style={styles.section}>
          <SectionLabel>{t('help.ui.diagnostics', 'Diagnostics')}</SectionLabel>
          {view.diagnostics.map((entry, index) => (
            <View key={`${entry.code}-${String(index)}`} style={styles.row}>
              <Badge tone="yellow" size="xs">
                {entry.code}
              </Badge>
              {entry.source !== undefined ? (
                <Text numberOfLines={1} ellipsizeMode="head" style={[styles.mono, styles.dim, styles.trail]}>
                  {entry.source}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      <CapabilityList label={t('help.ui.skills', 'Skills')} rows={view.skills} />
      <CapabilityList label={t('help.ui.tools', 'Tools')} rows={view.tools} />
      {view.truncated ? (
        <Text style={[styles.small, styles.faint]}>
          {t('help.ui.theToolCappedItsListsMoreExist', 'The tool capped its lists; more exist.')}
        </Text>
      ) : null}
    </>
  );
}

function CapabilityList({ label, rows }: { label: string; rows: HelpCapabilityRow[] }) {
  const t = useT();
  if (rows.length === 0) return null;
  const shown = rows.slice(0, HELP_LIST_LIMIT);
  return (
    <View style={styles.section}>
      <SectionLabel>{label}</SectionLabel>
      {shown.map((row, index) => (
        <View key={`${row.name}-${String(index)}`}>
          <View style={styles.row}>
            <Text numberOfLines={1} style={[styles.mono, row.active ? styles.text : styles.dim, styles.name]}>
              {row.name}
            </Text>
            {!row.active ? (
              <Badge size="xs" style={styles.chip}>
                {row.reason ?? t('help.ui.inactive', 'inactive')}
              </Badge>
            ) : null}
            {row.source !== undefined ? (
              <Text numberOfLines={1} ellipsizeMode="head" style={[styles.small, styles.faint, styles.trail]}>
                {row.source}
              </Text>
            ) : null}
          </View>
          {row.description ? <Text style={[styles.small, styles.dim]}>{row.description}</Text> : null}
        </View>
      ))}
      {rows.length > shown.length ? (
        <Text style={[styles.small, styles.faint]}>
          {t('help.ui.moreItems', 'and {count} more', { count: rows.length - shown.length })}
        </Text>
      ) : null}
    </View>
  );
}

function SetupDetail({ view }: { view: SetupReportView }) {
  const t = useT();
  const selection = [
    ...(view.preset !== undefined ? [t('help.ui.selectedMode', 'mode {name}', { name: view.preset })] : []),
    ...view.domains.map((domain) => t('help.ui.selectedDomain', 'domain {name}', { name: domain })),
    ...(view.profile !== undefined ? [t('help.ui.selectedProfile', 'profile {name}', { name: view.profile })] : []),
  ];
  return (
    <>
      {selection.length > 0 ? (
        <View style={styles.section}>
          <SectionLabel>{t('help.ui.selection', 'Selection')}</SectionLabel>
          <View style={styles.wrapRow}>
            {selection.map((item) => (
              <Badge key={item} size="xs">
                {item}
              </Badge>
            ))}
          </View>
        </View>
      ) : null}
      {view.checks.length > 0 ? (
        <View style={styles.section}>
          <SectionLabel>{t('help.ui.checks', 'Checks')}</SectionLabel>
          {view.checks.map((check) => (
            <View key={check.area} style={styles.entry}>
              <View style={styles.row}>
                <Text numberOfLines={1} style={[styles.mono, styles.text, styles.area]}>
                  {check.area}
                </Text>
                {check.passed ? (
                  <CheckIcon size={14} color="green" />
                ) : (
                  <Text numberOfLines={1} style={[styles.small, styles.error, styles.trail]}>
                    {check.problemCount === undefined
                      ? t('help.ui.checkFailed', 'failed')
                      : check.problemCount === 1
                        ? t('help.ui.oneProblem', '{count} problem', { count: check.problemCount })
                        : t('help.ui.problems', '{count} problems', { count: check.problemCount })}
                  </Text>
                )}
              </View>
              {!check.passed && check.guidance !== undefined ? (
                <Text numberOfLines={1} style={[styles.small, styles.faint]}>
                  {t('help.ui.guide', 'Guide:')}
                  {check.guidance}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      {view.skipped.length > 0 ? (
        <View style={styles.section}>
          <SectionLabel>{t('help.ui.skipped', 'Skipped')}</SectionLabel>
          {view.skipped.map((item) => (
            <Text key={item} style={[styles.small, styles.warning]}>
              {item}
            </Text>
          ))}
        </View>
      ) : null}
      {view.limitations !== undefined ? <Text style={[styles.small, styles.faint]}>{view.limitations}</Text> : null}
    </>
  );
}

/** Numbers line up down a column. */
const TABULAR = ['tabular-nums'] as ['tabular-nums'];

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  // The outcome alone: the counts sit in the figures below, so the header carries no second piece to cut.
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5), minWidth: 0 },
  primary: { flexShrink: 0, maxWidth: '70%', color: theme.colors.text },
  body: { gap: theme.spacing(4) },
  section: { gap: theme.spacing(2) },
  entry: { gap: theme.spacing(0.5) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  wrapRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
  name: { flexShrink: 1, minWidth: 0 },
  area: { flex: 1, minWidth: 0 },
  chip: { flexShrink: 0 },
  trail: { flex: 1, minWidth: 0, textAlign: 'right' },
  // Two figures a row on a phone.
  figures: { flexDirection: 'row', flexWrap: 'wrap', rowGap: theme.spacing(3) },
  figure: { width: '50%', gap: theme.spacing(0.5), paddingRight: theme.spacing(2) },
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
  value: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: TABULAR,
  },
  text: { color: theme.colors.text },
  hi: { color: theme.colors.hi },
  dim: { color: theme.colors.dim },
  faint: { color: theme.colors.faint },
  warning: { color: theme.colors.yellow },
  error: { color: theme.colors.red },
}));
