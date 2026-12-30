import { t, useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps, ToolOutputDescriptor } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  type StatusTone,
  SyntaxText,
  toolTone,
  ViewableImage,
} from '@agimon-ai/po-web-components';

import type { McpResultBlock } from '../../../../../../types/webMcp';
import {
  type McpStatusTone,
  matchMcpTool,
  mcpAppInvocationId,
  mcpArgumentSummary,
  mcpIdentityFromDetails,
  mcpImageBlocks,
  mcpResultBlocks,
  mcpResultView,
} from '../_lib/mcpToolMatch';
import { McpInlineApp } from './McpInlineApp';

const STATUS_TONE: Record<McpStatusTone, StatusTone> = {
  running: 'running',
  ok: 'ok',
  error: 'error',
  hint: 'neutral',
};

/** The Pi name split on its first underscore, for a call whose server the session has not named. */
function fallbackIdentity(toolName: string): { server: string; tool: string } {
  const separator = toolName.indexOf('_');
  if (separator <= 0) return { server: toolName, tool: '' };
  return { server: toolName.slice(0, separator), tool: toolName.slice(separator + 1) };
}

/** One block beyond text the result carried: a link, an embedded resource, structured content, or audio. */
function McpBlock({ block }: { block: McpResultBlock }) {
  const t = useT();
  switch (block.type) {
    case 'resource_link':
      return (
        <a
          href={block.uri}
          target="_blank"
          rel="noreferrer"
          data-testid="tool-result-mcp-link"
          className="truncate text-po-blue hover:underline"
          title={block.description ?? block.uri}
        >
          {block.title ?? block.name}
        </a>
      );
    case 'resource':
      return block.text !== undefined ? (
        // A resource arrives without a name, so its grammar is whatever the
        // text itself gives away; anything unrecognised stays plain.
        <SyntaxText data-testid="tool-result-mcp-resource" className="text-po-dim" text={block.text} />
      ) : (
        <span data-testid="tool-result-mcp-resource" className="truncate text-po-dim">
          {t('mcp.ui.binary', 'binary')} {block.mimeType ?? t('mcp.ui.resource', 'resource')} · {block.uri}
        </span>
      );
    case 'structured':
      return (
        <SyntaxText
          data-testid="tool-result-mcp-structured"
          className="text-po-dim"
          grammar="json"
          text={JSON.stringify(block.value, null, 2)}
        />
      );
    case 'audio':
      return (
        <span data-testid="tool-result-mcp-audio" className="text-po-dim">
          {t('mcp.ui.audio', 'audio ·')}
          {block.mimeType}
        </span>
      );
  }
}

/**
 * The MCP tool's timeline item, the web half of renderMcpCall and
 * renderMcpResult: `mcp | server / tool · k=v` in the header. The card starts
 * collapsed, unless the call rendered an MCP App, which stays visible.
 * Expanding shows the input arguments, then the output: the text lines, the
 * images Pi carries beside the text, the blocks the adapter put in the
 * details, and one status line.
 */
export function McpToolMessage({
  sessionId,
  toolCallId,
  toolName,
  args,
  result,
  output,
  running,
  isError,
  statuses,
  suppressOutputs,
  renderMcpApp,
}: ToolMessageRenderProps) {
  const t = useT();
  const identity =
    mcpIdentityFromDetails(result?.details) ?? matchMcpTool(toolName, statuses) ?? fallbackIdentity(toolName);
  const summary = mcpArgumentSummary(args);
  const images = mcpImageBlocks(result?.content ?? []);
  const blocks = mcpResultBlocks(result?.details);
  const details = result?.details;
  const app = !running && details !== null && typeof details === 'object' && 'app' in details ? details.app : undefined;
  const hasApp =
    app !== null &&
    typeof app === 'object' &&
    'version' in app &&
    app.version === 1 &&
    'resourceUri' in app &&
    typeof app.resourceUri === 'string';
  const appId = mcpAppInvocationId(details, toolCallId);
  const hasInput = Object.keys(args).length > 0;
  const view = mcpResultView({ output, expanded: true, isPartial: running, isError }, t);
  const hint = view.status?.tone === 'hint';
  const hasOutput = view.lines.length > 0 || view.status !== null || images.length > 0 || blocks.length > 0;

  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={hasInput || hasOutput}>
      {({ expanded }) => {
        return (
          <>
            {/* no-untranslated-jsx: ignore - MCP protocol identifier stays identical to tool headers and logs. */}
            <MessageItemHeader title="mcp">
              <span data-testid="tool-call-mcp" className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="shrink-0 text-po-dim">{identity.server}</span>
                <span className="shrink-0 text-po-faint">/</span>
                <span className="shrink-0 text-po-blue">{identity.tool}</span>
                {summary ? <span className="min-w-0 flex-1 truncate text-po-dim">· {summary}</span> : null}
              </span>
            </MessageItemHeader>
            {hasApp && !suppressOutputs ? (
              <MessageItemBody>
                {renderMcpApp ? (
                  renderMcpApp({ key: `${sessionId}:${appId}`, toolCallId: appId })
                ) : (
                  <McpInlineApp key={`${sessionId}:${appId}`} sessionId={sessionId} toolCallId={appId} />
                )}
              </MessageItemBody>
            ) : null}
            {expanded && hasInput ? (
              <MessageItemBody data-testid="tool-input-mcp" className="flex flex-col gap-1">
                <span className="text-sm text-po-dim">{t('mcp.ui.input', 'Input')}</span>
                <SyntaxText className="text-po-dim" grammar="json" text={JSON.stringify(args, null, 2)} />
              </MessageItemBody>
            ) : null}
            {expanded && hasOutput ? (
              <MessageItemBody
                data-testid="tool-result-mcp"
                data-mcp-server={identity.server}
                className="flex flex-col gap-1"
              >
                {hasInput ? <span className="text-sm text-po-dim">{t('mcp.ui.output', 'Output')}</span> : null}
                {view.lines.length > 0 ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-po-dim">{view.lines.join('\n')}</pre>
                ) : null}
                {!suppressOutputs &&
                  images.map((image, index) => (
                    <ViewableImage
                      key={`${String(index)}-${image.mimeType}`}
                      data-testid="tool-result-mcp-image"
                      src={`data:${image.mimeType};base64,${image.data}`}
                      alt={t('mcp.ui.result', '{tool} result {value2}', {
                        tool: identity.tool,
                        value2: String(index + 1),
                      })}
                      className="max-h-60 max-w-full rounded border border-po-border-soft"
                    />
                  ))}
                {blocks.map((block, index) => (
                  <McpBlock key={`${String(index)}-${block.type}`} block={block} />
                ))}
                {view.status ? (
                  <MessageItemStatus
                    data-testid="tool-result-mcp-status"
                    tone={STATUS_TONE[view.status.tone]}
                    glyph={view.status.glyph}
                    expands={hint}
                  >
                    {view.status.text}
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

/** The App and pictures a call returned, without opening any app during collection. Its text blocks stay in the card. */
export function mcpToolOutputs(props: ToolMessageRenderProps): readonly ToolOutputDescriptor[] {
  const { result, running, toolCallId, toolName, sessionId, renderMcpApp } = props;
  const details = result?.details;
  const app = !running && details !== null && typeof details === 'object' && 'app' in details ? details.app : undefined;
  const outputs: ToolOutputDescriptor[] = [];
  if (
    app !== null &&
    typeof app === 'object' &&
    'version' in app &&
    app.version === 1 &&
    'resourceUri' in app &&
    typeof app.resourceUri === 'string'
  ) {
    const appId = mcpAppInvocationId(details, toolCallId);
    outputs.push({
      id: 'app',
      title: t('mcp.ui.appOutputTitle', '{tool} MCP App', { tool: toolName }),
      content: renderMcpApp ? (
        renderMcpApp({ key: `${sessionId}:${appId}`, toolCallId: appId })
      ) : (
        <McpInlineApp key={`${sessionId}:${appId}`} sessionId={sessionId} toolCallId={appId} />
      ),
    });
  }
  for (const [index, block] of (result?.content ?? []).entries()) {
    if (block === null || typeof block !== 'object' || !('type' in block) || block.type !== 'image') continue;
    const image = mcpImageBlocks([block])[0];
    outputs.push({
      id: `image:${String(index)}`,
      title: t('mcp.ui.imageOutputTitle', '{tool} image {index}', { tool: toolName, index: index + 1 }),
      content: image ? (
        <ViewableImage
          src={`data:${image.mimeType};base64,${image.data}`}
          alt={t('mcp.ui.resultOutputAlt', '{tool} result', { tool: toolName })}
        />
      ) : null,
    });
  }
  return outputs;
}
