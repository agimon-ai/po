import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import { memo, useMemo, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  DELIMITED_COLUMN_STEP,
  DELIMITED_ROW_STEP,
  indexDelimited,
  readDelimitedWindow,
} from '../_lib/delimitedPreview';

/** Pure CSV/TSV preview shared with its design target. Labels never consume a source record. */
export const DelimitedArtifact = memo(function DelimitedArtifact({
  text,
  delimiter,
  initialRows = DELIMITED_ROW_STEP,
}: {
  text: string;
  delimiter: ',' | '\t';
  initialRows?: number;
}) {
  const t = useT();
  const document = useMemo(() => indexDelimited(text, delimiter), [text, delimiter]);
  const [window, setWindow] = useState({ document, rows: initialRows, columns: DELIMITED_COLUMN_STEP });
  const current =
    window.document === document ? window : { document, rows: initialRows, columns: DELIMITED_COLUMN_STEP };
  // Reset before committing a changed document, rather than briefly rendering its expanded predecessor.
  if (current !== window) setWindow(current);
  const rowCount = document.rowStarts.length;
  const rows = Math.min(rowCount, current.rows);
  const columns = Math.min(document.columns, current.columns);
  const cells = useMemo(
    () => readDelimitedWindow(text, delimiter, document, rows, columns),
    [text, delimiter, document, rows, columns],
  );
  return (
    <View style={styles.body}>
      <Text style={styles.meta} accessibilityLiveRegion="polite">
        {t(
          'workflow.preview.range',
          'Rows {rowStart}–{rows} of {rowCount} · Columns {columnStart}–{columns} of {columnCount}',
          {
            rowStart: rows === 0 ? 0 : 1,
            rows,
            rowCount,
            columnStart: columns === 0 ? 0 : 1,
            columns,
            columnCount: document.columns,
          },
        )}
      </Text>
      <Text style={styles.copy}>
        {t(
          'workflow.ui.scrollWithinThePreviewLoadMoreRowsOrColumnsWhenYouNeedThem',
          'Scroll within the preview. Load more rows or columns when you need them.',
        )}
      </Text>
      <ScrollView style={styles.preview} nestedScrollEnabled>
        <ScrollView horizontal>
          <View>
            <View style={styles.tableRow}>
              {Array.from({ length: columns }, (_, column) => (
                <Text key={column} selectable style={styles.cell}>
                  {t('workflow.preview.column', 'Column {column}', { column: column + 1 })}
                </Text>
              ))}
            </View>
            {cells.map((values, row) => (
              <View key={row} style={styles.tableRow}>
                {Array.from({ length: columns }, (_, column) => (
                  <Text key={column} selectable style={styles.cell}>
                    {values[column] ?? ''}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      </ScrollView>
      <Button
        variant="outline"
        size="card"
        disabled={rows === rowCount}
        onPress={() => setWindow({ ...current, rows: rows + DELIMITED_ROW_STEP })}
      >
        {rows === rowCount
          ? t('workflow.preview.allRows', 'All rows shown')
          : t('workflow.preview.moreRows', 'Show {count} more rows', {
              count: Math.min(DELIMITED_ROW_STEP, rowCount - rows),
            })}
      </Button>
      <Button
        variant="ghost"
        size="card"
        disabled={columns === document.columns}
        onPress={() => setWindow({ ...current, columns: columns + DELIMITED_COLUMN_STEP })}
      >
        {columns === document.columns
          ? t('workflow.preview.allColumns', 'All columns shown')
          : t('workflow.preview.moreColumns', 'Show {count} more columns', {
              count: Math.min(DELIMITED_COLUMN_STEP, document.columns - columns),
            })}
      </Button>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  body: { flex: 1, padding: theme.spacing(4), gap: theme.spacing(4) },
  copy: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.spacing(6),
    color: theme.colors.text,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.spacing(4.5),
    color: theme.colors.dim,
  },
  preview: {
    flex: 1,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.md,
  },
  tableRow: { flexDirection: 'row' },
  cell: {
    width: theme.spacing(36),
    padding: theme.spacing(2),
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: theme.colors['border-soft'],
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    color: theme.colors.text,
  },
}));
