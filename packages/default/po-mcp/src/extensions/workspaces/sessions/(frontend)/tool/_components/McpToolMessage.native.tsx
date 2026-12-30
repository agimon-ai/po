import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CopyButton,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  type StatusTone,
  toolTone,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Image, Linking, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';
import type { McpResultBlock } from '../../../../../../types/webMcp';
import {
  type McpStatusTone,
  matchMcpTool,
  mcpAppInvocationId,
  mcpIdentityFromDetails,
  mcpImageBlocks,
  mcpResultBlocks,
  mcpResultView,
} from '../_lib/mcpToolMatch';

const CHARACTER_PAGE = 640;
const LINE_PAGE = 12;
const BLOCK_PAGE = 2;
const IMAGE_PAGE = 1;
const STATUS_TONE: Record<McpStatusTone, StatusTone> = {
  running: 'running',
  ok: 'ok',
  error: 'error',
  hint: 'neutral',
};

function fallbackIdentity(toolName: string): { server: string; tool: string } {
  const separator = toolName.indexOf('_');
  if (separator <= 0) return { server: toolName, tool: '' };
  return { server: toolName.slice(0, separator), tool: toolName.slice(separator + 1) };
}

function hasApp(details: unknown): boolean {
  if (details === null || typeof details !== 'object' || !('app' in details)) return false;
  const app = details.app;
  return (
    app !== null &&
    typeof app === 'object' &&
    'version' in app &&
    app.version === 1 &&
    'resourceUri' in app &&
    typeof app.resourceUri === 'string'
  );
}

/** Copies always receive the original string, never the displayed prefix. */
function Literal({
  source,
  copy = false,
  all = false,
  revealed = false,
  label,
}: {
  source: string;
  copy?: boolean;
  all?: boolean;
  label?: string;
  revealed?: boolean;
}) {
  const t = useT();
  const [characters, setCharacters] = useState(all ? source.length : CHARACTER_PAGE * (revealed ? 2 : 1));
  const sourceLines = source.split('\n');
  const [lines, setLines] = useState(all ? sourceLines.length : LINE_PAGE * (revealed ? 2 : 1));
  const linePrefix = sourceLines.slice(0, lines).join('\n');
  let end = Math.min(characters, linePrefix.length);
  const last = linePrefix.charCodeAt(end - 1);
  const next = linePrefix.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  const visible = linePrefix.slice(0, end);
  return (
    <View style={styles.part}>
      {copy ? (
        <View style={styles.code}>
          <ScrollView horizontal contentContainerStyle={styles.codeScroll}>
            <Text selectable style={[styles.literal, styles.codeText]}>
              {visible}
            </Text>
          </ScrollView>
          <CopyButton
            text={source}
            label={label ?? t('mcp.ui.completeSource', 'complete source')}
            style={styles.copy}
          />
        </View>
      ) : (
        <Text selectable style={styles.literal}>
          {visible}
        </Text>
      )}
      {visible.length < source.length ? (
        <View style={styles.disclosure}>
          <Text style={styles.meta}>
            {t(
              'mcp.ui.sourceProgress',
              '{characters} of {totalCharacters} characters · {lines} of {totalLines} lines',
              {
                characters: visible.length,
                totalCharacters: source.length,
                lines: visible.split('\n').length,
                totalLines: sourceLines.length,
              },
            )}
          </Text>
          <Button
            variant="ghost"
            onPress={() => {
              setCharacters((value) => value + CHARACTER_PAGE);
              setLines((value) => value + LINE_PAGE);
            }}
          >
            {copy ? t('mcp.ui.showMoreSource', 'Show more source') : t('mcp.ui.showMoreOutput', 'Show more output')}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

function ResultBlock({ block, all }: { block: McpResultBlock; all: boolean }) {
  const t = useT();
  switch (block.type) {
    case 'resource_link':
      return (
        <Text accessibilityRole="link" style={styles.link} onPress={() => void Linking.openURL(block.uri)}>
          {block.title ?? block.name}
        </Text>
      );
    case 'resource':
      return block.text === undefined ? (
        <Text style={styles.meta}>
          {t('mcp.ui.binary', 'binary')} {block.mimeType ?? t('mcp.ui.resource', 'resource')} · {block.uri}
        </Text>
      ) : (
        <Literal source={block.text} copy all={all} label={t('mcp.ui.completeResource', 'complete resource')} />
      );
    case 'structured':
      return (
        <Literal
          source={JSON.stringify(block.value, null, 2)}
          copy
          all={all}
          label={t('mcp.ui.completeStructuredResult', 'complete structured result')}
        />
      );
    case 'audio':
      return (
        <Text style={styles.meta}>
          {t('mcp.ui.audio', 'audio ·')} {block.mimeType}
        </Text>
      );
  }
}

/** Bounded inline MCP results. The optional initial reveal is used by deterministic stories. */
export function McpToolMessage({
  defaultExpanded = false,
  initialReveal = 'first',
  ...props
}: ToolMessageRenderProps & {
  defaultExpanded?: boolean;
  initialReveal?: 'first' | 'output' | 'all';
}) {
  const t = useT();
  const all = initialReveal === 'all';
  const revealed = initialReveal === 'output';
  const identity =
    mcpIdentityFromDetails(props.result?.details) ??
    matchMcpTool(props.toolName, props.statuses) ??
    fallbackIdentity(props.toolName);
  const images = mcpImageBlocks(props.result?.content ?? []);
  const blocks = mcpResultBlocks(props.result?.details);
  const [imageCount, setImageCount] = useState(all ? images.length : IMAGE_PAGE);
  const [blockCount, setBlockCount] = useState(all ? blocks.length : BLOCK_PAGE);
  const view = mcpResultView(
    {
      output: props.output,
      expanded: true,
      isPartial: props.running,
      isError: props.isError,
    },
    t,
  );
  const hasInput = Object.keys(props.args).length > 0;
  const hasOutput = props.output.length > 0 || view.status !== null || images.length > 0 || blocks.length > 0;
  const app = !props.running && hasApp(props.result?.details);
  return (
    <MessageItem
      tone={toolTone(props)}
      expandable={hasInput || hasOutput}
      defaultExpanded={defaultExpanded}
      testID="tool-mcp"
    >
      {({ expanded: open }) => (
        <>
          {/* no-untranslated-jsx: ignore - MCP protocol identifier stays identical to tool headers and logs. */}
          <MessageItemHeader title="mcp" testID="tool-call-mcp">
            <Text numberOfLines={1} style={styles.call}>
              <Text style={styles.meta}>{identity.server} / </Text>
              <Text style={styles.link}>{identity.tool}</Text>
            </Text>
          </MessageItemHeader>
          {app ? (
            <MessageItemBody>
              {props.renderMcpApp?.({
                key: `${props.sessionId}:${mcpAppInvocationId(props.result?.details, props.toolCallId)}`,
                toolCallId: mcpAppInvocationId(props.result?.details, props.toolCallId),
              }) ?? (
                <Text style={styles.meta}>
                  {t(
                    'mcp.ui.thisMcpAppIsNotAvailableOnThisDevice',
                    'This MCP App is not available on this device. You can still read its output below.',
                  )}
                </Text>
              )}
            </MessageItemBody>
          ) : null}
          {open && hasInput ? (
            <MessageItemBody testID="tool-input-mcp" style={styles.part}>
              <Text style={styles.label}>{t('mcp.ui.input', 'Input')}</Text>
              <Literal
                source={JSON.stringify(props.args, null, 2)}
                copy
                all={all}
                label={t('mcp.ui.completeInput', 'complete input')}
              />
            </MessageItemBody>
          ) : null}
          {open && hasOutput ? (
            <MessageItemBody testID="tool-result-mcp" style={styles.part}>
              {hasInput ? <Text style={styles.label}>{t('mcp.ui.output', 'Output')}</Text> : null}
              {view.lines.length > 0 ? <Literal source={view.lines.join('\n')} all={all} revealed={revealed} /> : null}
              {images.slice(0, imageCount).map((image, index) => (
                <Image
                  key={index}
                  source={{ uri: `data:${image.mimeType};base64,${image.data}` }}
                  accessibilityLabel={t('mcp.ui.result', '{tool} result {value2}', {
                    tool: identity.tool,
                    value2: index + 1,
                  })}
                  resizeMode="contain"
                  style={styles.image}
                />
              ))}
              {imageCount < images.length ? (
                <View style={styles.disclosure}>
                  <Text style={styles.meta}>
                    {t('mcp.ui.imageProgress', '{count} of {total} images', {
                      count: imageCount,
                      total: images.length,
                    })}
                  </Text>
                  <Button variant="ghost" onPress={() => setImageCount((value) => value + IMAGE_PAGE)}>
                    {t('mcp.ui.showMoreImages', 'Show more images')}
                  </Button>
                </View>
              ) : null}
              {blocks.slice(0, blockCount).map((block, index) => (
                <ResultBlock key={index} block={block} all={all} />
              ))}
              {blockCount < blocks.length ? (
                <View style={styles.disclosure}>
                  <Text style={styles.meta}>
                    {t('mcp.ui.blockProgress', '{count} of {total} additional blocks', {
                      count: blockCount,
                      total: blocks.length,
                    })}
                  </Text>
                  <Button variant="ghost" onPress={() => setBlockCount((value) => value + BLOCK_PAGE)}>
                    {t('mcp.ui.showMoreBlocks', 'Show more blocks')}
                  </Button>
                </View>
              ) : null}
              {view.status ? (
                <MessageItemStatus tone={STATUS_TONE[view.status.tone]} glyph={view.status.glyph}>
                  {view.status.text}
                </MessageItemStatus>
              ) : null}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  part: { gap: theme.spacing(1.5), minWidth: 0 },
  disclosure: { gap: theme.spacing(1), alignItems: 'flex-start' },
  call: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  label: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  link: {
    color: theme.colors.blue,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  literal: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  codeText: { color: theme.colors.text },
  code: {
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
  },
  codeScroll: { padding: theme.spacing(2.5), paddingRight: theme.spacing(9) },
  copy: { position: 'absolute', top: theme.spacing(1.5), right: theme.spacing(1.5) },
  image: { width: '100%', height: 240, borderRadius: theme.borderRadius.md },
}));
