import { useT } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import RenderHTML from '@native-html/render';
import { Component, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { authorHtmlPolicy } from './authorHtmlPolicy';
import { assertAuthorActive, authorMediaError, validateAuthorSession } from './authorMediaValidation';

export interface NativeAuthorHtmlProps {
  expectedSessionId: string;
  sessionId: string;
  html: string;
  signal?: AbortSignal;
  onError?: (message: string) => void;
}
class HtmlBoundary extends Component<{ children: ReactNode; onError?: (message: string) => void }, { error: string }> {
  state = { error: '' };
  static getDerivedStateFromError(reason: unknown) {
    return { error: authorMediaError(reason) };
  }
  componentDidCatch(reason: unknown) {
    this.props.onError?.(authorMediaError(reason));
  }
  render() {
    return this.state.error ? (
      <Text accessibilityRole="alert" style={styles.error}>
        {this.state.error}
      </Text>
    ) : (
      this.props.children
    );
  }
}
/** Native semantic text layout, not a browser preview. No resource fetching, scripting, or link navigation. */
export function NativeAuthorHtmlView(props: NativeAuthorHtmlProps) {
  const t = useT();
  const { theme } = useUnistyles();
  const [width, setWidth] = useState(0);
  const [aborted, setAborted] = useState(props.signal?.aborted ?? false);
  useEffect(() => {
    setAborted(props.signal?.aborted ?? false);
    const abort = () => setAborted(true);
    props.signal?.addEventListener('abort', abort, { once: true });
    return () => props.signal?.removeEventListener('abort', abort);
  }, [props.signal]);
  const content = useMemo(() => {
    try {
      validateAuthorSession(props.expectedSessionId, props.sessionId);
      assertAuthorActive(props.signal);
      return { policy: authorHtmlPolicy(props.html), source: { html: props.html }, error: '' };
    } catch (reason) {
      return { error: authorMediaError(reason) };
    }
  }, [props.expectedSessionId, props.sessionId, props.html, props.signal, aborted]);
  useEffect(() => {
    if (content.error) props.onError?.(content.error);
  }, [content.error, props.onError]);
  const family = fontOf(theme.fontFamily.sans);
  return (
    <View style={styles.root} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      <Text style={styles.hint}>
        {t(
          'native.author.htmlPreviewHint',
          'Native text preview. Browser CSS, images, scripts and navigation are not supported.',
        )}
      </Text>
      {content.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {content.error}
        </Text>
      ) : width > 0 && content.source ? (
        <ScrollView>
          <HtmlBoundary key={props.html} onError={props.onError}>
            <RenderHTML
              {...content.policy}
              source={content.source}
              contentWidth={width}
              enableCSSInlineProcessing={false}
              systemFonts={[family]}
              baseStyle={{ color: theme.colors.text, fontFamily: family, fontSize: theme.fontSize.base }}
              renderersProps={{ a: { onPress: () => {} } }}
            />
          </HtmlBoundary>
        </ScrollView>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, backgroundColor: theme.colors.deep },
  hint: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    padding: theme.spacing(3),
  },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    padding: theme.spacing(3),
  },
}));
