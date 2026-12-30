import { useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { imagegenToolView } from '../_lib/imagegenToolView';
import { imageViewerTab } from './SessionImages.native';
import { FittedImage } from './SessionImagesView.native';

/** Tallest the image gets in the card; the web caps it at 24rem. */
const IMAGE_MAX_HEIGHT = 384;

/**
 * The imagegen tool's timeline item on native, as the web's ImagegenToolMessage:
 * the prompt in the header and, expanded by default, the image full width with
 * the tool's own lines under it. Tapping the image opens it full size.
 */
export function ImagegenToolMessage(props: ToolMessageRenderProps) {
  const { result, output, running, isError, sessionId } = props;
  const t = useT();
  const view = imagegenToolView(props);
  const label = view.prompt || t('imageGen.generated', 'Generated image');
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable defaultExpanded>
      {({ expanded }) => (
        <>
          <MessageItemHeader title="imagegen">
            <View testID="tool-call-imagegen" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.prompt]}>
                {view.prompt}
              </Text>
              <Text style={[styles.sans, styles.faint]}>
                {view.editing ? t('imageGen.edit', 'edit') : t('imageGen.generate', 'generate')}
              </Text>
            </View>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody testID="tool-result-imagegen">
              {running ? (
                <MessageItemStatus tone="running">{t('imageGen.creating', 'creating image')}</MessageItemStatus>
              ) : null}
              {isError ? <MessageItemStatus tone="error">{t('imageGen.failed', 'failed')}</MessageItemStatus> : null}
              {!isError && view.src ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('imageGen.open', 'Open {name}', { name: label })}
                  disabled={sessionId === null}
                  onPress={() => {
                    if (sessionId !== null && view.src)
                      props.openTransientTab(
                        imageViewerTab(sessionId, { id: `transcript-${props.toolCallId}`, label, src: view.src }),
                      );
                  }}
                >
                  <FittedImage src={view.src} maxHeight={IMAGE_MAX_HEIGHT} />
                </Pressable>
              ) : null}
              {view.inputImages.length > 0 ? (
                <View accessibilityLabel={t('imageGen.inputs', 'Input images')} style={styles.inputs}>
                  <Text style={[styles.sans, styles.dim]}>{t('imageGen.inputs', 'Input images')}</Text>
                  {view.inputImages.map((input, index) => (
                    <View key={`${String(index)}-${input.path}`}>
                      <Text selectable style={[styles.mono, styles.text]}>
                        {input.path}
                      </Text>
                      <Text selectable style={[styles.mono, styles.dim]}>
                        sha256 {input.sha256}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
              {resultTextLines(result, output).map((line, index) => (
                <Text
                  key={`${String(index)}-${line}`}
                  selectable
                  style={[styles.sans, isError ? styles.error : styles.dim]}
                >
                  {line}
                </Text>
              ))}
              {isError && view.authFailure?.kind === 'sign_in_required' && props.openSettings ? (
                <View style={styles.authCtaRow}>
                  <Button
                    variant="outline"
                    size="card"
                    testID="po-feature-sign-in-cta"
                    onPress={() => props.openSettings?.('providers', { anchor: 'openai-codex' })}
                  >
                    {t('imageGen.signInInProviders', 'Sign in to OpenAI Codex')}
                  </Button>
                </View>
              ) : null}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  authCtaRow: { alignItems: 'flex-start', paddingTop: theme.spacing(1) },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  prompt: { flex: 1, minWidth: 0, color: theme.colors.text },
  faint: { flexShrink: 0, color: theme.colors.faint },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  inputs: { gap: theme.spacing(1) },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  error: { color: theme.colors.red },
}));
