import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, Input, LockIcon } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { SpreadsheetView } from '../../../../../../types/spreadsheetApi';
import type {} from '../../../../../../types/unistyles.native';
import { cellName, columnName } from '../_lib/spreadsheetRange';

export type SpreadsheetPhoneAction =
  | 'insertRow'
  | 'deleteRow'
  | 'insertColumn'
  | 'deleteColumn'
  | 'addSheet'
  | 'undo'
  | 'consent';

export interface SpreadsheetCanvasViewNativeProps {
  view?: SpreadsheetView;
  /** Set while the workbook opens for the first time, or when it could not open. */
  state?: 'ready' | 'loading' | 'error';
  message?: { tone: 'dim' | 'red'; text: string };
  /** The one selected cell; the phone edits a cell at a time. */
  selection?: { row: number; column: number };
  /** The text in the cell field while the selected cell is being edited. */
  draft?: string;
  busy?: boolean;
  onSelectSheet?: (name: string) => void;
  onSelect?: (cell: { row: number; column: number }) => void;
  onDraft?: (text: string | undefined) => void;
  onCommit?: () => void;
  onAction?: (action: SpreadsheetPhoneAction) => void;
}

const ROW_HEADER = 44;
const COLUMN_HEADER = 28;
/** Tap targets stay at least this tall even where the workbook's rows are shorter. */
const MIN_ROW = 44;

/**
 * The phone's spreadsheet canvas: the web canvas's toolbar, cell field, banners and sheet tabs on one
 * column. Tap a cell to select it and edit it in the cell field. Resizing and Region/Comment marks
 * stay on the web for now.
 */
export function SpreadsheetCanvasViewNative({
  view,
  state = 'ready',
  message,
  selection,
  draft,
  busy = false,
  onSelectSheet,
  onSelect,
  onDraft,
  onCommit,
  onAction,
}: SpreadsheetCanvasViewNativeProps) {
  const t = useT();
  if (state === 'loading' || view === undefined)
    return (
      <View style={styles.root}>
        <Text
          accessibilityRole={state === 'error' ? 'alert' : undefined}
          style={[styles.note, state === 'error' ? styles.red : null]}
        >
          {state === 'error'
            ? (message?.text ?? t('spreadsheet.cannotOpen', 'Po could not open this workbook.'))
            : t('spreadsheet.opening', 'Opening workbook…')}
        </Text>
      </View>
    );

  const { sheet } = view;
  const editable = !sheet.protected && !busy;
  const active = selection === undefined ? undefined : sheet.rows[selection.row]?.[selection.column];
  const lineEdits = editable && selection !== undefined;
  const action = (name: SpreadsheetPhoneAction, label: string, enabled: boolean) => (
    <Button key={name} size="sm" variant="ghost" disabled={!enabled} onPress={() => onAction?.(name)}>
      {label}
    </Button>
  );

  return (
    <View style={styles.root}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.bar}
        contentContainerStyle={styles.toolbar}
      >
        {action('insertRow', t('spreadsheet.insertRow', 'Insert row'), lineEdits)}
        {action('deleteRow', t('spreadsheet.deleteRow', 'Delete row'), lineEdits)}
        {action('insertColumn', t('spreadsheet.insertColumn', 'Insert column'), lineEdits)}
        {action('deleteColumn', t('spreadsheet.deleteColumn', 'Delete column'), lineEdits)}
        {action('addSheet', t('spreadsheet.addSheet', 'Add sheet'), !busy)}
        {action('undo', t('spreadsheet.undo', 'Undo'), !busy && view.revision > 0)}
      </ScrollView>
      <Text accessibilityRole="text" style={styles.status}>
        {view.file.state === 'saved'
          ? t('spreadsheet.saved', 'Changes save to the file')
          : view.file.state === 'readOnly'
            ? t('spreadsheet.artifactLocal', 'Artifact: changes stay here')
            : t('spreadsheet.unsaved', 'Not saved yet')}
      </Text>
      <View style={styles.field}>
        <Text style={styles.cellName}>{selection === undefined ? '' : cellName(selection.row, selection.column)}</Text>
        <Input
          size="sm"
          style={styles.input}
          accessibilityLabel={t('spreadsheet.cellContents', 'Cell contents')}
          placeholder={selection === undefined ? t('spreadsheet.tapCell', 'Tap a cell') : undefined}
          disabled={!editable || selection === undefined}
          value={draft ?? active?.input ?? ''}
          onFocus={() => {
            if (draft === undefined) onDraft?.(active?.input ?? '');
          }}
          onChangeText={(text) => onDraft?.(text)}
          onSubmitEditing={() => onCommit?.()}
          returnKeyType="done"
        />
      </View>
      {sheet.protected ? (
        <View style={styles.banner}>
          <LockIcon size={16} color="dim" />
          <Text style={[styles.note, styles.flex]}>
            {t('spreadsheet.protectedSheet', '{name} is protected in the workbook, so Po keeps it read-only.', {
              name: sheet.name,
            })}
          </Text>
        </View>
      ) : null}
      {view.file.state === 'consent' ? (
        <View style={styles.banner}>
          <Text style={[styles.note, styles.ask, styles.flex]}>
            {t(
              'spreadsheet.lossy',
              "This workbook has parts Po's engine may simplify when it saves ({parts}). Your changes stay here until you choose to save.",
              { parts: view.file.lossyParts.join(', ') },
            )}
          </Text>
          <Button size="sm" variant="outline" disabled={busy} onPress={() => onAction?.('consent')}>
            {t('spreadsheet.save', 'Save to the file')}
          </Button>
        </View>
      ) : null}
      {message === undefined ? null : (
        <Text
          accessibilityRole={message.tone === 'red' ? 'alert' : undefined}
          accessibilityLiveRegion="polite"
          style={[styles.note, message.tone === 'red' ? styles.red : null]}
        >
          {message.text}
        </Text>
      )}
      <ScrollView horizontal style={styles.flex}>
        <ScrollView>
          <View style={styles.row}>
            <View style={[styles.header, { width: ROW_HEADER, height: COLUMN_HEADER }]} />
            {sheet.widths.map((width, column) => (
              <View key={column} style={[styles.header, { width, height: COLUMN_HEADER }]}>
                <Text style={[styles.headerText, selection?.column === column ? styles.hi : null]}>
                  {columnName(column)}
                </Text>
              </View>
            ))}
          </View>
          {sheet.rows.map((cells, row) => {
            const height = Math.max(MIN_ROW, sheet.heights[row] ?? 0);
            return (
              <View key={row} style={styles.row}>
                <View style={[styles.header, { width: ROW_HEADER, height }]}>
                  <Text style={[styles.headerText, selection?.row === row ? styles.hi : null]}>{row + 1}</Text>
                </View>
                {sheet.widths.map((width, column) => {
                  const cell = cells[column];
                  const selected = selection?.row === row && selection.column === column;
                  return (
                    <Pressable
                      key={column}
                      accessibilityRole="button"
                      accessibilityLabel={`${cellName(row, column)} ${cell?.text ?? t('spreadsheet.empty', 'empty')}`}
                      accessibilityState={{ selected }}
                      onPress={() => onSelect?.({ row, column })}
                      style={[styles.cell, { width, height }, selected ? styles.selected : null]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.cellText,
                          cell?.numeric ? styles.numeric : null,
                          cell?.bold ? styles.bold : null,
                        ]}
                      >
                        {cell?.text ?? ''}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            );
          })}
        </ScrollView>
      </ScrollView>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={[styles.bar, styles.tabBar]}
        contentContainerStyle={styles.tabs}
      >
        {view.sheets.map((entry) => (
          <Button
            key={entry.name}
            size="sm"
            variant={entry.name === sheet.name ? 'secondary' : 'ghost'}
            accessibilityState={{ selected: entry.name === sheet.name }}
            disabled={busy}
            onPress={() => onSelectSheet?.(entry.name)}
          >
            {entry.protected ? (
              <View style={styles.tab}>
                <LockIcon size={14} accessibilityLabel={t('spreadsheet.protected', 'protected')} />
                <Text style={styles.headerText}>{entry.name}</Text>
              </View>
            ) : (
              entry.name
            )}
          </Button>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  root: { flex: 1, backgroundColor: theme.colors.panel },
  flex: { flex: 1 },
  // A horizontal ScrollView grows to fill a column unless told not to.
  bar: { flexGrow: 0, flexShrink: 0 },
  tabBar: { borderTopWidth: 1, borderColor: theme.colors.border },
  toolbar: {
    gap: theme.spacing(1),
    paddingHorizontal: theme.spacing(2),
    // A 28pt sm button plus this padding keeps its 44pt tap target inside the bar.
    paddingVertical: theme.spacing(2),
  },
  status: {
    paddingHorizontal: theme.spacing(3),
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(2),
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  cellName: {
    minWidth: 48,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    color: theme.colors.text,
  },
  input: { flex: 1 },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  note: {
    padding: theme.spacing(3),
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
  ask: { padding: 0, color: theme.colors.magenta },
  red: { color: theme.colors.red },
  row: { flexDirection: 'row' },
  header: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.rail,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  headerText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  hi: { color: theme.colors.hi },
  cell: {
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(2),
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  selected: { borderWidth: 2, borderColor: theme.colors.selected },
  cellText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.text },
  numeric: { textAlign: 'right', fontVariant: ['tabular-nums'] },
  bold: { fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  tab: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  tabs: {
    gap: theme.spacing(1),
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(2),
  },
}));
