import {
  t,
  type ToolMessageRenderProps,
  type ToolOutputDescriptor,
  useT,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  collapseLines,
  type HashlineBody,
  hashlineBody,
  HashlineLines,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemHeaderAccessoryContext,
  StatusBadge,
  MessageItemStatus,
  parseFileHeader,
  parseTaggedLine,
  PathText,
  type StatusTone,
  ViewableImage,
} from '@agimon-ai/po-web-components';
import { memo, type ReactNode, useMemo } from 'react';

import { pluginToolRenderer } from '../../lib/pluginRegistry';
import { imagesFromContent, textFromContent, type ToolEntry } from '../../lib/sessionModel';
import { toolMessageProps } from '../../lib/toolMessageProps';
import { ToolRendererBoundary } from '../../lib/ToolRendererBoundary';
import { useImageRefs } from '../../stores/imageRefStore';

const MAX_PREVIEW_LINES = 12;

/** Hashline wire text without its anchors and file tags, or undefined when the output is not hashline. */
function hashlineOutput(output: string): HashlineBody | undefined {
  const wire = output
    .split('\n')
    .some((line) => parseFileHeader(line) !== undefined || parseTaggedLine(line) !== undefined);
  return wire ? hashlineBody(null, output, 'grep', true) : undefined;
}

type AttachmentKind = 'image' | 'audio' | 'video' | 'pdf' | 'text' | 'file';

interface HostAttachment {
  kind: AttachmentKind;
  mimeType: string;
  name: string;
  data?: string;
  text?: string;
  uri?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function attachmentKind(mimeType: string): AttachmentKind {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType.startsWith('text/')) return 'text';
  return 'file';
}

function attachmentName(block: Record<string, unknown>, index: number): string {
  for (const key of ['title', 'name', 'filename', 'fileName']) {
    if (typeof block[key] === 'string' && block[key].length > 0) return block[key];
  }
  if (typeof block.uri === 'string' && block.uri.length > 0) return block.uri.split('/').at(-1) || block.uri;
  return `attachment-${String(index + 1)}`;
}

/** Binary and linked result blocks a tool returned outside its ordinary text. */
function hostAttachments(entry: ToolEntry): HostAttachment[] {
  const content = entry.result?.content ?? [];
  // An image sent by reference shows once its entry is read; until then it has no data to draw.
  const images = imagesFromContent(content).map((image, index): HostAttachment => ({
    kind: 'image',
    mimeType: image.mimeType,
    name: `${entry.name}-result-${String(index + 1)}`,
    data: image.data,
  }));
  const details = isRecord(entry.result?.details) ? entry.result.details : undefined;
  const blocks = [...content, ...(Array.isArray(details?.blocks) ? details.blocks : [])];
  const other = blocks.flatMap((candidate, index): HostAttachment[] => {
    if (!isRecord(candidate) || candidate.type === 'text' || candidate.type === 'image') return [];
    const resource = candidate.type === 'resource' && isRecord(candidate.resource) ? candidate.resource : candidate;
    const mimeType = typeof resource.mimeType === 'string' ? resource.mimeType : 'application/octet-stream';
    const data =
      typeof resource.data === 'string' ? resource.data : typeof resource.blob === 'string' ? resource.blob : undefined;
    const text = typeof resource.text === 'string' ? resource.text : undefined;
    const uri = typeof resource.uri === 'string' ? resource.uri : undefined;
    if (data === undefined && text === undefined && uri === undefined) return [];
    return [{ kind: attachmentKind(mimeType), mimeType, name: attachmentName(resource, index), data, text, uri }];
  });
  return [...images, ...other];
}

/** Text a tool returned inline: it reads in the tool's card and never becomes an output slide. */
function isInlineText(attachment: HostAttachment): boolean {
  return attachment.text !== undefined && attachment.data === undefined;
}

/** The files and pictures an outputs gallery lifts out of the tool's card. */
function outputAttachments(entry: ToolEntry): HostAttachment[] {
  return hostAttachments(entry).filter((attachment) => !isInlineText(attachment));
}

const VISUAL_MIME = /^(?:image|video)\/|^text\/html\b/u;
const VISUAL_SCAN_DEPTH = 8;
const VISUAL_SCAN_NODES = 2000;

/**
 * Whether a call's result carries something to look at: an image, a video, or an HTML widget (an MCP App's `ui://`
 * resource). It also looks inside the calls a tool made for the agent, such as exec's, since those render nested.
 * Bounded, because it runs on every grouped row.
 */
export function hasVisualOutput(entry: ToolEntry): boolean {
  let nodes = VISUAL_SCAN_NODES;
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > VISUAL_SCAN_DEPTH || --nodes < 0) return false;
    if (Array.isArray(value)) return value.some((item) => visit(item, depth + 1));
    if (!isRecord(value)) return false;
    if (value.type === 'image') return true;
    if (typeof value.mimeType === 'string' && VISUAL_MIME.test(value.mimeType)) return true;
    if (typeof value.resourceUri === 'string' && value.resourceUri.startsWith('ui://')) return true;
    return Object.values(value).some((child) => visit(child, depth + 1));
  };
  return visit(entry.result, 0);
}

function attachmentUrl(attachment: HostAttachment): string | undefined {
  if (attachment.data !== undefined) return `data:${attachment.mimeType};base64,${attachment.data}`;
  if (attachment.uri === undefined) return undefined;
  return /^(?:https?):\/\//u.test(attachment.uri) ? attachment.uri : undefined;
}

function HostAttachmentView({ attachment, index }: { attachment: HostAttachment; index: number }) {
  const url = attachmentUrl(attachment);
  if (attachment.kind === 'text' && attachment.text !== undefined) {
    return (
      <pre
        data-testid="tool-output-text-file"
        className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-po-border-soft p-2"
      >
        {attachment.text}
      </pre>
    );
  }
  if (url !== undefined && attachment.kind === 'image') {
    return (
      <ViewableImage
        src={url}
        alt={attachment.name}
        data-testid="tool-output-image"
        className="h-auto max-h-96 max-w-full rounded-md border border-po-border-soft object-contain"
      />
    );
  }
  if (url !== undefined && attachment.kind === 'video') {
    return (
      <video
        src={url}
        controls
        preload="metadata"
        data-testid="tool-output-video"
        className="max-h-96 max-w-full self-start rounded-md border border-po-border-soft"
      >
        <track kind="captions" />
      </video>
    );
  }
  if (url !== undefined && attachment.kind === 'audio') {
    return (
      <audio src={url} controls preload="metadata" data-testid="tool-output-audio" className="w-full">
        <track kind="captions" />
      </audio>
    );
  }
  if (url !== undefined && attachment.kind === 'pdf') {
    return (
      <iframe
        src={url}
        title={attachment.name}
        data-testid="tool-output-pdf"
        className="h-[480px] w-full rounded-md border border-po-border-soft bg-po-deep"
      />
    );
  }
  return url !== undefined ? (
    <a
      href={url}
      download={attachment.name}
      target="_blank"
      rel="noreferrer"
      data-testid="tool-output-file"
      className="self-start rounded-md border border-po-border px-3 py-2 text-po-blue hover:border-po-blue/60"
    >
      {attachment.name} · {attachment.mimeType}
    </a>
  ) : (
    <span
      key={index}
      data-testid="tool-output-file"
      className="self-start rounded-md border border-po-border px-3 py-2 text-base text-po-dim"
    >
      {attachment.name} · {attachment.mimeType}
    </span>
  );
}

function toneOf(entry: ToolEntry): StatusTone {
  return entry.running ? 'running' : entry.isError ? 'error' : 'ok';
}

/**
 * The host's own item for a tool no plugin claims: the argument summary in
 * the header and the result's text and safe browser previews, with long text
 * clipped until expanded, on the same shell every plugin message is built from.
 */
function HostToolMessage({
  entry,
  slotProps,
  suppressOutputs,
}: {
  entry: ToolEntry;
  slotProps: WebPluginSlotProps;
  suppressOutputs?: boolean;
}) {
  const t = useT();
  const lines = entry.output.length > 0 ? entry.output.split('\n') : [];
  const hashline = useMemo(() => hashlineOutput(entry.output), [entry.output]);
  const total = hashline ? hashline.shown.length : lines.length;
  const attachments = suppressOutputs
    ? hostAttachments(entry).filter(isInlineText)
    : hostAttachments(entry).filter(
        (attachment) => attachment.kind !== 'image' || attachment.data !== undefined || attachment.uri !== undefined,
      );
  return (
    <MessageItem tone={toneOf(entry)} expandable={total > MAX_PREVIEW_LINES}>
      {({ expanded }) => {
        const text = collapseLines(lines, MAX_PREVIEW_LINES, expanded);
        const rows = hashline && collapseLines(hashline.shown, MAX_PREVIEW_LINES, expanded);
        const hidden = rows ? rows.hidden : text.hidden;
        const hasText = rows ? rows.shown.length > 0 || hashline?.notice !== undefined : text.shown.length > 0;
        return (
          <>
            <MessageItemHeader title={entry.name}>
              <span className="min-w-0 flex-1 truncate">{entry.argSummary}</span>
            </MessageItemHeader>
            {hasText || attachments.length > 0 ? (
              <MessageItemBody className="flex flex-col gap-2">
                {rows && hashline ? (
                  <div data-testid="tool-output" className="flex flex-col gap-1">
                    <HashlineLines lines={rows.shown} gutter={hashline.gutter} />
                    {hashline.notice !== undefined ? <span className="text-po-dim">{hashline.notice}</span> : null}
                  </div>
                ) : text.shown.length > 0 ? (
                  <pre data-testid="tool-output" className="whitespace-pre-wrap break-words">
                    <PathText
                      text={text.shown.join('\n')}
                      onFileLink={(path) => {
                        const tab = slotProps.fileTabFor(path);
                        return tab && (() => slotProps.openTransientTab(tab));
                      }}
                    />
                  </pre>
                ) : null}
                {attachments.map((attachment, index) => (
                  <HostAttachmentView
                    key={`${attachment.mimeType}:${attachment.name}:${String(index)}`}
                    attachment={attachment}
                    index={index}
                  />
                ))}
                {hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('webDashboard.session.showMoreLines', 'show {count} more line(s)', { count: hidden })}
                  </MessageItemStatus>
                ) : null}
              </MessageItemBody>
            ) : null}
          </>
        );
      }}
    </MessageItem>
  );
}

/** Resolves sealed transcript image references only when an output is actually mounted. */
function ToolOutputContent({
  entry,
  slotProps,
  statuses,
  id,
  index,
}: {
  entry: ToolEntry;
  slotProps: WebPluginSlotProps;
  statuses: Readonly<Record<string, string>>;
  id: string;
  index: number;
}) {
  const result = useImageRefs(entry.result);
  const resolved = result === entry.result ? entry : { ...entry, result };
  const renderer = pluginToolRenderer(entry.name, statuses, result?.details);
  if (renderer?.outputs) {
    return renderer.outputs(outputProps(slotProps, resolved, statuses)).find((output) => output.id === id)?.content;
  }
  const attachment = outputAttachments(resolved)[index];
  return attachment ? <HostAttachmentView attachment={attachment} index={index} /> : null;
}

/** Pure, opt-in collection. Existing message rendering never calls this or mounts a second output. */
export function toolOutputDescriptors(
  entry: ToolEntry,
  slotProps: WebPluginSlotProps,
  statuses: Readonly<Record<string, string>>,
): readonly ToolOutputDescriptor[] {
  try {
    const renderer = pluginToolRenderer(entry.name, statuses, entry.result?.details);
    const outputs = renderer?.outputs
      ? renderer.outputs(outputProps(slotProps, entry, statuses))
      : outputAttachments(entry).map((attachment, index) => ({
          id: `attachment:${String(index)}`,
          title: attachment.name,
        }));
    return outputs.map((output, index) => ({
      id: `${entry.toolCallId}:${output.id}`,
      title: output.title,
      content: (
        <ToolRendererBoundary key={`${entry.toolCallId}:${output.id}`} toolName={entry.name}>
          {(failed) =>
            failed ? (
              <p role="alert">
                {t(
                  'webDashboard.session.outputDisplayFailed',
                  'This output could not be displayed. View activity for tool details.',
                )}
              </p>
            ) : (
              <ToolOutputContent entry={entry} slotProps={slotProps} statuses={statuses} id={output.id} index={index} />
            )
          }
        </ToolRendererBoundary>
      ),
    }));
  } catch {
    // A faulty output provider must not take down the transcript or lose its original result.
    return [
      {
        id: `${entry.toolCallId}:output-unavailable`,
        title: t('webDashboard.session.outputUnavailable', 'Output unavailable'),
        content: (
          <div>
            <p role="alert">
              {t(
                'webDashboard.session.outputSeparateFailed',
                'This output could not be separated from its tool details.',
              )}
            </p>
            <ToolCard entry={entry} slotProps={slotProps} statuses={statuses} />
          </div>
        ),
      },
    ];
  }
}

/** Collects one-line summaries without mounting the tool card. */
export function toolActivitySummaries(
  entry: ToolEntry,
  slotProps: WebPluginSlotProps,
  statuses: Readonly<Record<string, string>>,
): readonly string[] {
  try {
    const renderer = pluginToolRenderer(entry.name, statuses, entry.result?.details);
    return (
      renderer?.activity?.({
        ...toolMessageProps(slotProps, entry, statuses),
        toolActivity: (call) => {
          try {
            const nested = pluginToolRenderer(call.toolName, statuses, call.result?.details);
            return nested?.activity?.(nestedProps(entry, call, slotProps, statuses)) ?? [];
          } catch {
            return [];
          }
        },
      }) ?? []
    );
  } catch {
    return [];
  }
}

type NestedCall = Parameters<NonNullable<ToolMessageRenderProps['renderTool']>>[0];

/** The props a nested tool's renderer gets: the call as the parent recorded it, settled, and no nesting of its own. */
function nestedProps(
  parent: ToolEntry,
  call: NestedCall,
  slotProps: WebPluginSlotProps,
  statuses: Readonly<Record<string, string>>,
  suppressOutputs?: boolean,
): ToolMessageRenderProps {
  return {
    ...slotProps,
    suppressOutputs,
    toolCallId: `${parent.toolCallId}:${call.toolName}`,
    toolName: call.toolName,
    args: call.args,
    statuses,
    result: call.result,
    output: textFromContent(call.result?.content),
    running: false,
    isError: call.isError,
  };
}

/** What the nested call's own tool collects as outputs; empty when no plugin claims it or it collects nothing. */
function nestedToolOutputs(
  parent: ToolEntry,
  call: NestedCall,
  slotProps: WebPluginSlotProps,
  statuses: Readonly<Record<string, string>>,
): readonly ToolOutputDescriptor[] {
  const renderer = pluginToolRenderer(call.toolName, statuses, call.result?.details);
  return renderer?.outputs?.(nestedProps(parent, call, slotProps, statuses)) ?? [];
}

/** A tool's props for output collection, reaching the outputs of calls it made on the agent's behalf. */
function outputProps(
  slotProps: WebPluginSlotProps,
  entry: ToolEntry,
  statuses: Readonly<Record<string, string>>,
): ToolMessageRenderProps {
  return {
    ...toolMessageProps(slotProps, entry, statuses),
    toolOutputs: (call) => nestedToolOutputs(entry, call, slotProps, statuses),
  };
}

/**
 * Another tool's own card for a call made on its behalf, with the call's recorded args and result. Null when no
 * plugin claims the tool. It gets no `renderTool` itself, so a card inside a card cannot nest further. It follows
 * the parent's `suppressOutputs`, since a view that lifts outputs out also lifts the nested ones.
 */
export function nestedToolCard(
  parent: ToolEntry,
  call: NestedCall,
  slotProps: WebPluginSlotProps,
  statuses: Readonly<Record<string, string>>,
  suppressOutputs?: boolean,
): ReactNode {
  const renderer = pluginToolRenderer(call.toolName, statuses, call.result?.details);
  if (!renderer) return null;
  const props = nestedProps(parent, call, slotProps, statuses, suppressOutputs);
  return (
    <ToolRendererBoundary toolName={call.toolName}>
      {(failed) => (failed ? <FallbackOutput output={props.output} /> : <renderer.message {...props} />)}
    </ToolRendererBoundary>
  );
}

/** A failed renderer's raw output, shown without hashline anchors when it carries them. */
function FallbackOutput({ output }: { output: string }) {
  const hashline = hashlineOutput(output);
  if (!hashline) return <pre className="whitespace-pre-wrap break-words text-sm">{output}</pre>;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <HashlineLines lines={hashline.shown} gutter={hashline.gutter} />
      {hashline.notice !== undefined ? <span className="text-po-dim">{hashline.notice}</span> : null}
    </div>
  );
}
/**
 * One tool call in the timeline. The plugin that registered the tool owns
 * the whole item through its `message` renderer, the web half of the TUI's
 * renderShell 'self'; the host only marks the row, catches a renderer that
 * throws, and stands in for a tool nobody claims.
 */
export const ToolCard = memo(function ToolCard({
  entry: shown,
  slotProps,
  statuses,
  suppressOutputs,
}: {
  entry: ToolEntry;
  slotProps: WebPluginSlotProps;
  statuses: Readonly<Record<string, string>>;
  suppressOutputs?: boolean;
}) {
  const t = useT();
  // Renderers read result images inline, so one the transcript sent by reference is filled in once read.
  const result = useImageRefs(shown.result);
  const entry = useMemo(() => (result === shown.result ? shown : { ...shown, result }), [shown, result]);
  const renderer = pluginToolRenderer(entry.name, statuses, entry.result?.details);
  const state = toneOf(entry);
  const props: ToolMessageRenderProps = {
    ...toolMessageProps(slotProps, entry, statuses),
    suppressOutputs,
    renderTool: (call) => nestedToolCard(entry, call, slotProps, statuses, suppressOutputs),
  };
  // ponytail: mirrors po-hook's status key; share a constant if another consumer needs it.
  const hookStatus = statuses[`repository-hooks:${entry.toolCallId}:post`]?.trim();
  const hookBadge = hookStatus ? (
    <StatusBadge tone="running" title={hookStatus} aria-label={hookStatus} data-testid="tool-hook-status">
      {t('webDashboard.session.hookBadge', 'HOOK')}
    </StatusBadge>
  ) : null;
  return (
    <ToolRendererBoundary key={entry.toolCallId} toolName={entry.name}>
      {(failed) => (
        <div
          data-testid="entry-tool"
          data-tool-name={entry.name}
          data-tool-state={state}
          data-tool-renderer={failed ? 'failed' : renderer ? 'plugin' : 'host'}
        >
          <MessageItemHeaderAccessoryContext value={hookBadge}>
            {renderer && !failed ? (
              <renderer.message {...props} />
            ) : (
              <HostToolMessage entry={entry} slotProps={slotProps} suppressOutputs={suppressOutputs} />
            )}
          </MessageItemHeaderAccessoryContext>
        </div>
      )}
    </ToolRendererBoundary>
  );
});
