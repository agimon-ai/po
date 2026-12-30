import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { resultText, searchQuery, skillMatches } from '../_lib/skillToolView';

/**
 * The search_skills tool's timeline item on native, as the web's: the query
 * and match count in the header and, once expanded, each match by name with
 * its description.
 */
export function SearchSkillsToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const query = searchQuery(args);
  const matches = result === null || isError ? [] : skillMatches(result, output);
  const count =
    result === null || isError ? undefined : `${matches.length} ${matches.length === 1 ? 'skill' : 'skills'}`;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="search_skills">
            <View testID="tool-call-search_skills" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, query === undefined ? styles.dim : styles.primary]}>
                {query ?? t('skill.ui.allSkills', 'all skills')}
              </Text>
              {count !== undefined ? (
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  · {count}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {!expanded ? null : isError ? (
            <MessageItemBody testID="tool-result-search_skills">
              <Text selectable style={[styles.sans, styles.error]}>
                {resultText(result, output)}
              </Text>
            </MessageItemBody>
          ) : result === null ? (
            running ? (
              <MessageItemBody testID="tool-result-search_skills">
                <MessageItemStatus tone="running">{t('skill.ui.running', 'running')}</MessageItemStatus>
              </MessageItemBody>
            ) : null
          ) : matches.length === 0 ? (
            <MessageItemBody testID="tool-result-search_skills">
              <Text style={[styles.sans, styles.dim]}>{t('skill.ui.noSkillsMatch', 'No skills match.')}</Text>
            </MessageItemBody>
          ) : (
            <MessageItemBody testID="tool-result-search_skills">
              <View style={styles.list}>
                {matches.map((match) => (
                  <View key={match.name}>
                    <Text selectable style={[styles.sans, styles.name]}>
                      {match.name}
                    </Text>
                    {match.description.length > 0 ? (
                      <Text selectable style={styles.description}>
                        {match.description}
                      </Text>
                    ) : null}
                  </View>
                ))}
              </View>
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  primary: { flexShrink: 1, color: theme.colors.text },
  dim: { flexShrink: 1, color: theme.colors.dim },
  detail: { flexShrink: 0, color: theme.colors.faint },
  error: { color: theme.colors.red },
  list: { gap: theme.spacing(2) },
  name: { fontWeight: '600', color: theme.colors.hi },
  description: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
