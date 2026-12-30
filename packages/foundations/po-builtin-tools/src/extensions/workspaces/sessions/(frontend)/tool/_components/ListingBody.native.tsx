import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItemBody, MessageItemStatus } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { listingEntry, listResultView, resultText } from '../_lib/builtinToolView';

/**
 * The body shared by find and ls on native, as the web's ListingBody: Pi's
 * listing lines, collapsed to twenty until the item expands, with the limit
 * warning its details carry. One row per line: the name leads in full ink, its
 * folder follows dimmed and truncates from the front, so the nearest folder
 * stays readable on a phone.
 */
export function ListingBody({
  tool,
  limitKey,
  limitUnit,
  expanded,
  props,
}: {
  tool: string;
  limitKey: string;
  limitUnit: string;
  expanded: boolean;
  props: ToolMessageRenderProps;
}) {
  const t = useT();
  const { result, output, running, isError } = props;
  if (isError) {
    return (
      <MessageItemBody testID={`tool-result-${tool}`}>
        <Text selectable style={[styles.sans, styles.error]}>
          {resultText(result, output)}
        </Text>
      </MessageItemBody>
    );
  }
  if (result === null) {
    return running ? (
      <MessageItemBody testID={`tool-result-${tool}`}>
        <MessageItemStatus tone="running">{t('builtin.ui.running', 'running')}</MessageItemStatus>
      </MessageItemBody>
    ) : null;
  }
  const view = listResultView(result, output, expanded, limitKey, limitUnit, t);
  if (view.lines.length === 0 && view.truncated === undefined) return null;
  return (
    <MessageItemBody testID={`tool-result-${tool}`}>
      {view.lines.map((line, index) => {
        const entry = listingEntry(line);
        return (
          <View key={`${String(index)}-${line}`} style={styles.row} accessibilityLabel={line}>
            <Text numberOfLines={1} selectable style={[styles.mono, styles.name]}>
              {entry.name}
            </Text>
            {entry.folder.length > 0 ? (
              <Text numberOfLines={1} ellipsizeMode="head" style={[styles.mono, styles.folder]}>
                {entry.folder}
              </Text>
            ) : null}
          </View>
        );
      })}
      {view.hidden > 0 ? (
        <MessageItemStatus expands>
          {t('builtin.ui.moreLines', '{count} more lines', { count: view.hidden })}
        </MessageItemStatus>
      ) : null}
      {view.truncated !== undefined ? <Text style={[styles.mono, styles.warning]}>{view.truncated}</Text> : null}
    </MessageItemBody>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  row: { flexDirection: 'row', alignItems: 'baseline', gap: theme.spacing(2), minWidth: 0 },
  name: { flexShrink: 0, maxWidth: '100%', color: theme.colors.text },
  folder: { flexShrink: 1, minWidth: 0, color: theme.colors.dim },
  warning: { color: theme.colors.yellow },
  error: { color: theme.colors.red },
}));
