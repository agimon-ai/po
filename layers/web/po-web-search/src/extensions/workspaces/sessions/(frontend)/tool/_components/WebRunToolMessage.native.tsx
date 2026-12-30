import { useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  SectionLabel,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Linking, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { webRunToolView } from '../_lib/webRunToolView';

/**
 * The web_run tool's timeline item on native, as the web's. Beside the long
 * tool name a phone row holds only one piece, so the header keeps what was
 * searched, opened or found whole; the web's full sentence and how the web
 * was reached open the body, over the cited sources and the answer text. Each source is one compact row, its
 * domain whole and its title cut first, and opens in the browser. A failed
 * call shows only its reason in red; the header carries the failure.
 */
export function WebRunToolMessage(props: ToolMessageRenderProps) {
  const { result, output, running, isError } = props;
  const t = useT();
  const view = webRunToolView(props, t);
  const access =
    view.access === 'cached'
      ? t('webSearch.access.cached', 'cached')
      : view.access === 'indexed'
        ? t('webSearch.access.indexed', 'indexed')
        : view.access === 'live'
          ? t('webSearch.access.live', 'live')
          : '';
  const label =
    access && view.sharedConversation
      ? t('webSearch.access.conversation', '{access} · with recent conversation', { access })
      : access;
  const lines = resultTextLines(result, output);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={t('webSearch.title', 'web search')}>
            <View testID="tool-call-web_run" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                {view.subject || view.summary}
              </Text>
            </View>
          </MessageItemHeader>
          {!expanded ? null : isError ? (
            lines.length > 0 || (view.authFailure?.kind === 'sign_in_required' && props.openSettings) ? (
              <MessageItemBody testID="tool-result-web_run">
                {lines.length > 0 ? (
                  <Text selectable style={[styles.sans, styles.error]}>
                    {lines.join('\n')}
                  </Text>
                ) : null}
                {view.authFailure?.kind === 'sign_in_required' && props.openSettings ? (
                  <View style={styles.authCtaRow}>
                    <Button
                      variant="outline"
                      size="card"
                      testID="po-feature-sign-in-cta"
                      onPress={() => props.openSettings?.('providers', { anchor: 'openai-codex' })}
                    >
                      {t('webSearch.signInInProviders', 'Sign in to OpenAI Codex')}
                    </Button>
                  </View>
                ) : null}
              </MessageItemBody>
            ) : null
          ) : running && lines.length === 0 ? (
            <MessageItemBody testID="tool-result-web_run">
              <MessageItemStatus tone="running">{t('webSearch.searching', 'searching')}</MessageItemStatus>
            </MessageItemBody>
          ) : (
            <MessageItemBody testID="tool-result-web_run" style={styles.body}>
              <Text style={[styles.small, styles.faint]}>
                {view.summary}
                {label ? ` · ${label}` : ''}
              </Text>
              {running ? (
                <MessageItemStatus tone="running">{t('webSearch.searching', 'searching')}</MessageItemStatus>
              ) : null}
              {view.sources.length > 0 ? (
                <View accessibilityLabel={t('webSearch.sources', 'Sources')} style={styles.section}>
                  <SectionLabel>{t('webSearch.sources', 'Sources')}</SectionLabel>
                  {view.sources.map((source) => (
                    <Pressable
                      key={source.url}
                      accessibilityRole="link"
                      accessibilityLabel={source.title ? `${source.title}, ${source.domain}` : source.domain}
                      onPress={() => void Linking.openURL(source.url)}
                      style={styles.source}
                    >
                      <Text numberOfLines={1} style={[styles.small, styles.domain, source.title ? null : styles.title]}>
                        {source.domain}
                      </Text>
                      {source.title ? (
                        <Text numberOfLines={1} style={[styles.small, styles.title]}>
                          {source.title}
                        </Text>
                      ) : null}
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {lines.length > 0 ? (
                <View style={styles.answer}>
                  {lines.map((line, index) => (
                    <Text key={`${String(index)}-${line}`} selectable style={[styles.sans, styles.dim]}>
                      {line}
                    </Text>
                  ))}
                </View>
              ) : null}
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 },
  primary: { flexShrink: 1, minWidth: 0, color: theme.colors.text },
  body: { gap: theme.spacing(3) },
  authCtaRow: { alignItems: 'flex-start', paddingTop: theme.spacing(2) },
  section: { gap: theme.spacing(1) },
  answer: { gap: theme.spacing(1) },
  source: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: theme.spacing(2),
    minWidth: 0,
    paddingVertical: theme.spacing(1),
  },
  // The domain says where the claim comes from, so it stays whole; the title yields first.
  domain: { flexShrink: 0, maxWidth: '50%', color: theme.colors.dim },
  title: { flexShrink: 1, minWidth: 0, color: theme.colors.blue },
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
  dim: { color: theme.colors.dim },
  faint: { color: theme.colors.faint },
  error: { color: theme.colors.red },
}));
