import { useT } from '@agimon-ai/po-core/native';
import { fenceGrammarOf, hashlineSnippet, MERMAID_LANGUAGE } from '@agimon-ai/po-web-components/text';
import { useMemo } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { codePrefix } from '../lib/reading';
import { useReadingPage } from '../lib/useReadingPage';
import { CopyButton } from './CopyButton';
import { HashlineLines } from './HashlineLines';
import { ShowMore } from './ShowMore';

/*
 * A fenced code block: the source in selectable mono type that scrolls
 * sideways rather than wrapping, and a copy button that says when it worked.
 *
 * A fence quoting hashline output renders as the read card does, with its
 * agent-only anchors and file tags neither shown nor copied.
 *
 * ponytail: ordinary fences get no syntax colouring and mermaid gets no
 * diagram yet; a mermaid fence shows its source, which is still the whole content.
 */

export interface CodeBlockProps {
  /** The block's source, without the fence lines. */
  text: string;
  /** The fence's language word, such as `ts`; the web reads it from a `language-*` class. */
  language?: string;
  /** Initial reveal pages, useful for a reader restored to a known position. */
  initialPage?: number;
}

export function CodeBlock({ text, language, initialPage = 1 }: CodeBlockProps) {
  const t = useT();
  const { page, reveal } = useReadingPage(text, initialPage);
  const snippet = useMemo(
    () => (language?.toLowerCase() === MERMAID_LANGUAGE ? undefined : hashlineSnippet(text)),
    [language, text],
  );
  const visible = codePrefix(text, Math.max(initialPage, page));
  const label =
    language === undefined ? undefined : t('nativeComponents.codeBlock.label', '{language} code', { language });
  if (snippet !== undefined) {
    return (
      <View style={styles.root}>
        <View style={styles.block} accessibilityLabel={label}>
          <HashlineLines
            lines={snippet.shown}
            gutter={snippet.gutter}
            grammar={fenceGrammarOf(language?.toLowerCase())}
            initialPage={initialPage}
            style={styles.scroll}
          />
          <CopyButton text={snippet.copyText} style={styles.copy} />
        </View>
      </View>
    );
  }
  return (
    <View style={styles.root}>
      <View style={styles.block} accessibilityLabel={label}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.scroll}>
          <Text selectable style={styles.code}>
            {visible}
          </Text>
        </ScrollView>

        <CopyButton text={text} style={styles.copy} />
      </View>
      {visible.length < text.length ? (
        <ShowMore
          label={t('nativeComponents.codeBlock.showMore', 'Show more code')}
          summary={t(
            'nativeComponents.codeBlock.summary',
            '{shownChars} of {totalChars} characters · {shownLines} of {totalLines} lines',
            {
              shownChars: visible.length,
              totalChars: text.length,
              shownLines: visible.split('\n').length,
              totalLines: text.split('\n').length,
            },
          )}
          onPress={reveal}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { gap: theme.spacing(2), minWidth: 0 },
  block: {
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
  },
  // The right padding keeps the first line clear of the copy button.
  scroll: { padding: theme.spacing(2.5), paddingRight: theme.spacing(9) },
  code: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  copy: { position: 'absolute', top: theme.spacing(1.5), right: theme.spacing(1.5) },
}));
