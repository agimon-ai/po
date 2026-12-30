import { useLocale, useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReviewComment } from '@agimon-ai/po-web-components';
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { FileEditsDiffHunk } from '../../../../../types/fileEditsApi';

const ROW_STEP = 200;
type Selection = Pick<ReviewComment, 'snippet' | 'side' | 'startLine' | 'endLine'>;

/** Mount only the disclosed prefix; source line numbers and single-line comment anchors stay intact. */
export function FileDiff({
  hunks,
  comment,
  initialRows = ROW_STEP,
  label = 'file-diff',
}: {
  hunks: readonly FileEditsDiffHunk[];
  comment: (selection: Selection) => void;
  initialRows?: number;
  label?: string;
}) {
  const t = useT();
  const locale = useLocale();
  const [limit, setLimit] = useState(initialRows);
  const total = useMemo(() => hunks.reduce((count, hunk) => count + hunk.rows.length, 0), [hunks]);
  const visible = useMemo(() => {
    const result: FileEditsDiffHunk[] = [];
    let remaining = limit;
    for (const hunk of hunks) {
      if (remaining <= 0) break;
      result.push({ ...hunk, rows: hunk.rows.slice(0, remaining) });
      remaining -= hunk.rows.length;
    }
    return result;
  }, [hunks, limit]);
  return (
    <View style={styles.diff} testID={label}>
      {visible.map((hunk, index) => {
        return hunk.rows.length ? (
          <View key={`${hunk.start}-${index}`}>
            <Text style={styles.meta}>{t('fileEdit.ui.lineValue1', 'line {value1}', { value1: hunk.start })}</Text>
            {hunk.rows.map((row, position) => (
              <Button
                key={`${row.line}-${position}`}
                variant="ghost"
                accessibilityLabel={t('fileEdit.ui.commentOnValue1LineValue2', 'comment on {value1} line {value2}', {
                  value1: row.marker === '-' ? t('fileEdit.ui.removed', 'removed') : t('fileEdit.ui.new', 'new'),
                  value2: row.line,
                })}
                onPress={() =>
                  comment({
                    snippet: row.content,
                    side: row.marker === '-' ? 'old' : 'new',
                    startLine: row.line,
                    endLine: row.line,
                  })
                }
              >
                <Text
                  selectable
                  style={row.marker === '+' ? styles.added : row.marker === '-' ? styles.removed : styles.code}
                >
                  {row.marker} {row.line} {row.content}
                </Text>
              </Button>
            ))}
          </View>
        ) : null;
      })}
      {total ? (
        <View style={styles.diff}>
          <Text accessibilityLiveRegion="polite" style={styles.meta}>
            {t('fileEdit.ui.showingValue1OfValue2Rows', 'Showing {value1} of {value2} rows', {
              value1: Math.min(limit, total).toLocaleString(locale),
              value2: total.toLocaleString(locale),
            })}
          </Text>
          {limit < total ? (
            <Button variant="outline" onPress={() => setLimit((value) => Math.min(total, value + ROW_STEP))}>
              {t('fileEdit.ui.showValue1MoreRows', 'Show {value1} more rows', {
                value1: Math.min(ROW_STEP, total - limit),
              })}
            </Button>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  diff: { gap: theme.spacing(2) },
  code: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.text },
  added: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.green },
  removed: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.red },
  meta: { fontSize: theme.fontSize.sm, color: theme.colors.dim },
}));
