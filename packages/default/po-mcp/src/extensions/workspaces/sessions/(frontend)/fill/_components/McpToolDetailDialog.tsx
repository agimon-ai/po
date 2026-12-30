import { currentLocale, useT } from '@agimon-ai/po-core/web';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { McpSessionToolDetail } from '../../../../../../types/webMcp';
import { fetchSessionTool } from '../_lib/mcpSessionToolApi';

export interface McpToolTarget {
  sessionId: string;
  server: string;
  tool: string;
  piName?: string;
  inContext?: boolean;
}

type Loaded = { key: string; detail?: McpSessionToolDetail; error?: string };

function keyOf(target: McpToolTarget): string {
  return `${target.sessionId}\u0000${target.server}\u0000${target.tool}`;
}

/** One MCP declaration's description, complete input schema and estimated context cost. */
export function McpToolDetailDialog({ target, onClose }: { target: McpToolTarget | null; onClose: () => void }) {
  const t = useT();
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    if (target === null) return;
    let live = true;
    const key = keyOf(target);
    void fetchSessionTool(target.sessionId, target.server, target.tool).then((result) => {
      if (!live) return;
      setLoaded(result.ok ? { key, detail: result.detail } : { key, error: result.error });
    });
    return () => {
      live = false;
    };
  }, [target]);

  // A response for another row is never shown under this one's title.
  const current = target !== null && loaded?.key === keyOf(target) ? loaded : null;
  const detail = current?.detail;
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent data-testid="mcp-tool-detail-dialog">
        <DialogHeader className="items-start px-4 py-4 sm:px-5">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <DialogTitle className="break-words leading-snug">
              {detail?.piName ?? target?.piName ?? (target === null ? '' : `${target.server} · ${target.tool}`)}
            </DialogTitle>
            <DialogDescription>
              {target === null ? '' : `${target.server} / ${target.tool}. `}
              {target?.inContext === false ? t('mcp.ui.notInTheModelContext', 'Not in the model context. ') : ''}
              {detail === undefined
                ? t('mcp.ui.descriptionAndCompleteInputSchema', 'Description and complete input schema.')
                : t('mcp.ui.estimatedSchemaCostTokens', 'Estimated schema cost: ~{value1} tokens.', {
                    value1: detail.tokens.toLocaleString(currentLocale()),
                  })}
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 px-4 py-4 sm:px-5 sm:py-5">
          {current === null ? (
            <output className="text-sm text-po-dim">{t('mcp.ui.loadingTheTool', 'Loading the tool...')}</output>
          ) : null}
          {current?.error === undefined ? null : <output className="text-sm text-po-dim">{current.error}</output>}
          {detail === undefined ? null : (
            <>
              <section className="flex flex-col gap-1">
                <p className="text-sm font-semibold text-po-dim">{t('mcp.ui.description', 'description')}</p>
                <p className="whitespace-pre-wrap text-base text-po-text">
                  {detail.description ?? t('mcp.ui.noDescription', 'No description.')}
                </p>
              </section>
              {detail.warnings?.length ? (
                <section
                  aria-label={t('mcp.ui.toolWarnings', 'Tool warnings')}
                  className="flex flex-col gap-1 text-base text-po-yellow"
                >
                  {detail.warnings.map((warning) => (
                    <p key={`${warning.source}:${warning.path}:${warning.message}`}>
                      {warning.source} {warning.path}: {warning.message}
                    </p>
                  ))}
                </section>
              ) : null}
              <section className="flex min-h-0 flex-col gap-1">
                <p className="text-sm font-semibold text-po-dim">{t('mcp.ui.inputSchema', 'input schema')}</p>
                <pre
                  data-testid="mcp-tool-detail-schema"
                  className="max-h-96 overflow-auto rounded border border-po-border-soft p-2 font-mono text-sm text-po-text"
                >
                  {JSON.stringify(detail.inputSchema, null, 2)}
                </pre>
              </section>
            </>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
