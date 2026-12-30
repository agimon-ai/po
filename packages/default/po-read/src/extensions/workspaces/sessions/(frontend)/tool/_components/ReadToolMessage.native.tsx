import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  HashlineLines,
  hashlineBody,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  ToolPathLink,
  toolTone,
  ToolResultImage,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { readCallView, resultImages } from '../_lib/readToolView';

/** Height an image result gets in the card; the web caps it at 24rem. */
const IMAGE_HEIGHT = 240;

/**
 * The read tool's timeline item on native, as the web's ReadToolMessage: the
 * path and range in the header and, once expanded, the anchored lines with a
 * line-number gutter and any image the read returned, or the tool's message
 * in red when the read failed.
 */
export function ReadToolMessage(props: ToolMessageRenderProps) {
  const { args, result, output, running, isError, fileTabFor, openTransientTab } = props;
  const t = useT();
  const view = readCallView(args, t);
  const images = resultImages(result?.content ?? []);
  const tab = fileTabFor(view.path);
  const body = result === null || isError ? null : hashlineBody(result, output, 'read', true);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable defaultExpanded={false}>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Tool identifier matches the invocation. */}
          <MessageItemHeader title="read">
            <View testID="tool-call-read" style={styles.summary}>
              <ToolPathLink path={view.path} {...(tab === undefined ? {} : { onOpen: () => openTransientTab(tab) })} />
              {view.details.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  · {view.details.join(' · ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {expanded ? (
            isError ? (
              <MessageItemBody testID="tool-result-read">
                <MessageItemStatus tone="error">{t('read.ui.failed', 'failed')}</MessageItemStatus>
                {resultTextLines(result, output).map((line, index) => (
                  <Text key={`${String(index)}-${line}`} selectable style={[styles.sans, styles.error]}>
                    {line}
                  </Text>
                ))}
              </MessageItemBody>
            ) : body === null ? (
              running ? (
                <MessageItemBody testID="tool-result-read">
                  <MessageItemStatus tone="running">{t('read.ui.running', 'running')}</MessageItemStatus>
                </MessageItemBody>
              ) : null
            ) : body.shown.length === 0 && body.notice === undefined && images.length === 0 ? null : (
              <MessageItemBody testID="tool-result-read">
                <HashlineLines lines={body.shown} gutter={body.gutter} path={view.path} />
                {images.map((image, index) => (
                  <ToolResultImage
                    key={`${image.mimeType}:${String(index)}`}
                    host={props}
                    data={image.data}
                    mimeType={image.mimeType}
                    accessibilityLabel={t('read.ui.resultImage', 'Read result {index}', { index: index + 1 })}
                    testID="tool-result-read-image"
                    resizeMode="contain"
                    style={styles.image}
                  />
                ))}
                {body.notice !== undefined ? <Text style={[styles.sans, styles.detail]}>{body.notice}</Text> : null}
              </MessageItemBody>
            )
          ) : null}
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
  detail: { flexShrink: 1, color: theme.colors.faint },
  error: { color: theme.colors.red },
  image: {
    width: '100%',
    height: IMAGE_HEIGHT,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
}));
