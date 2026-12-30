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

import { renderImageViewerTab } from '../../_components/RenderImages.native';
import { RenderImagesGrid, RenderImageViewer } from '../../_components/RenderImagesView.native';
import { designToolView } from '../_lib/designToolView';

/** The web DesignToolCard on native: member and story in the header, screenshots and text when opened. */
export function DesignToolCard(props: ToolMessageRenderProps) {
  const t = useT();
  const { args, result, running, isError, sessionId } = props;
  const view = designToolView(args, result, t);
  const shots = view.tiles.length;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - the exec member name the developer called */}
          <MessageItemHeader title={`design.${view.member}`}>
            <View testID="tool-call-design" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.story]}>
                {view.summary}
              </Text>
              {shots > 0 ? (
                <Text style={[styles.sans, styles.faint]}>
                  {shots === 1
                    ? t('styleSystem.ui.renderCountOne', '{count} render', { count: shots })
                    : t('styleSystem.ui.renderCount', '{count} renders', { count: shots })}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody testID="tool-result-design">
              {running ? (
                <MessageItemStatus tone="running">{t('styleSystem.ui.rendering', 'rendering')}</MessageItemStatus>
              ) : null}
              {shots > 0 || running ? (
                <RenderImagesGrid
                  images={view.tiles}
                  state={shots > 0 ? 'ready' : 'loading'}
                  onOpen={(id) => {
                    const tile = view.tiles.find((item) => item.id === id);
                    if (!tile || sessionId === null) return;
                    props.openTransientTab(
                      tile.artifact
                        ? renderImageViewerTab(sessionId, tile.artifact)
                        : {
                            id: `design-${props.toolCallId}-${tile.id}`,
                            label: tile.label,
                            panel: () => <RenderImageViewer image={tile} state="ready" />,
                          },
                    );
                  }}
                />
              ) : null}
              {view.warnings.map((warning) => (
                <Text key={warning} style={[styles.sans, styles.warning]}>
                  {warning}
                </Text>
              ))}
              {view.lines.length > 0 ? (
                <Text selectable numberOfLines={40} style={[styles.mono, styles.dim]}>
                  {view.lines.join('\n')}
                </Text>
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
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  story: { flex: 1, minWidth: 0, color: theme.colors.text },
  faint: { flexShrink: 0, color: theme.colors.faint },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  dim: { color: theme.colors.dim },
  warning: { color: theme.colors.yellow },
}));
