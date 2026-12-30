import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { CodeBlock, MessageItem, MessageItemBody, MessageItemHeader, toolTone } from '@agimon-ai/po-web-components';

import { type DiscoverHint, discoverSummary, discoverToolName, discoverView } from '../_lib/execToolView';

export type DiscoverToolCardProps = ToolMessageRenderProps & { defaultExpanded?: boolean };

/** The discover tool's timeline item: folded to what was asked for, open to what came back. */
export function DiscoverToolCard({ args, output, running, isError, defaultExpanded = false }: DiscoverToolCardProps) {
  const t = useT();
  const declarations = typeof args.namespace === 'string' && args.namespace !== '' && !isError;
  const view = declarations ? discoverView(output) : { hints: [], body: output };
  const hintLabel: Readonly<Record<DiscoverHint['label'], string>> = {
    Guide: t('codemode.ui.guideLabel', 'Guide'),
    Owner: t('codemode.ui.ownerLabel', 'Owner'),
    Related: t('codemode.ui.relatedLabel', 'Related'),
  };
  return (
    // Nothing to open until something came back; the header's badge says it is running.
    <MessageItem tone={toolTone({ running, isError })} expandable={output !== ''} defaultExpanded={defaultExpanded}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={discoverToolName}>
            <span data-testid={`tool-call-${discoverToolName}`} className="min-w-0 flex-1 truncate text-po-text">
              {discoverSummary(args, t)}
            </span>
          </MessageItemHeader>
          {expanded && output !== '' ? (
            <MessageItemBody data-testid={`tool-result-${discoverToolName}`} className="flex flex-col gap-2">
              {view.hints.length > 0 ? (
                <dl data-testid="discover-hints" className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
                  {view.hints.map((hint) => (
                    <div key={hint.label} className="contents">
                      <dt className="font-semibold text-po-dim">{hintLabel[hint.label]}</dt>
                      <dd className="min-w-0 truncate font-mono text-po-text" title={hint.value}>
                        {hint.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {declarations ? (
                <div className="max-h-96 overflow-auto">
                  <CodeBlock text={view.body} className="language-ts" />
                </div>
              ) : (
                <pre
                  data-testid="tool-output"
                  className={`max-h-96 overflow-auto font-mono text-sm break-words whitespace-pre-wrap ${isError ? 'text-po-red' : 'text-po-text'}`}
                >
                  {output}
                </pre>
              )}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
