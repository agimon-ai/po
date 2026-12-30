import type { PoMcpWidgetProps } from '@agimon-ai/po-core/mcpWidget';
import { useT } from '@agimon-ai/po-core/web';
import type { ReactNode } from 'react';

/** Presentational primitives only. Each package chooses its own fields and result presentation. */
export function McpToolFrame({
  title,
  phase,
  result,
  error,
  children,
}: Pick<PoMcpWidgetProps, 'phase' | 'result' | 'error'> & { title: string; children?: ReactNode }) {
  const t = useT();
  const failed = phase === 'error' || result?.isError === true;
  const status = failed
    ? t('webComponents.mcpWidget.failed', 'Tool failed')
    : phase === 'result'
      ? t('webComponents.mcpWidget.received', 'Result received')
      : phase === 'cancelled'
        ? t('webComponents.mcpWidget.cancelled', 'Tool cancelled')
        : phase === 'running'
          ? t('webComponents.mcpWidget.running', 'Running tool...')
          : phase === 'preparing'
            ? t('webComponents.mcpWidget.preparing', 'Preparing tool...')
            : t('webComponents.mcpWidget.connecting', 'Connecting to host...');
  return (
    <section className="min-w-0 rounded-md border border-po-border bg-po-bg p-4 text-base text-po-text">
      <h1 className="m-0 break-words text-lg font-semibold">{title}</h1>
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={failed ? 'my-2 text-po-red' : 'my-2 text-po-dim'}
      >
        {error ?? status}
      </p>
      {children}
    </section>
  );
}

function fieldText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}...` : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return fieldText(value.join(', '));
  return undefined;
}

export function McpToolFields({ fields }: { fields: readonly (readonly [string, unknown])[] }) {
  const t = useT();
  const values = fields.flatMap(([label, value]) => {
    const text = fieldText(value);
    return text === undefined || text === '' ? [] : [{ label, text }];
  });
  if (values.length === 0) return null;
  return (
    <dl aria-label={t('webComponents.mcpWidget.details', 'Tool details')} className="my-3 flex min-w-0 flex-col gap-2">
      {values.map(({ label, text }) => (
        <div key={label} className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
          <dt className="text-sm text-po-dim">{label}</dt>
          <dd className="m-0 min-w-0 whitespace-pre-wrap break-all text-sm">{text}</dd>
        </div>
      ))}
    </dl>
  );
}

export function McpToolOutput({ result }: Pick<PoMcpWidgetProps, 'result'>) {
  const t = useT();
  if (result === null) return null;
  const limit = 8000;
  let text = '';
  let truncated = false;
  let nonText = 0;
  for (const block of result.content ?? []) {
    if (block.type !== 'text') {
      nonText += 1;
      continue;
    }
    const part = `${text ? '\n' : ''}${typeof block.text === 'string' ? block.text : ''}`;
    const remaining = Math.max(0, limit - text.length);
    truncated ||= part.length > remaining;
    text += part.slice(0, remaining);
  }
  if (!text && result.structuredContent) {
    const value = JSON.stringify(result.structuredContent, null, 2);
    text = value.slice(0, limit);
    truncated = value.length > limit;
  }
  return (
    <details open className="min-w-0 rounded-md border border-po-border-soft">
      <summary className="cursor-pointer bg-po-panel p-3 text-sm focus-visible:outline">
        {t('webComponents.mcpWidget.output', 'Tool output')}
      </summary>
      <pre
        tabIndex={0}
        aria-label={t('webComponents.mcpWidget.outputPreview', 'Tool output preview')}
        className="m-0 max-h-72 overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-sm"
      >
        {text ||
          (nonText
            ? t('webComponents.mcpWidget.nonText', 'Non-text result returned to the agent.')
            : t('webComponents.mcpWidget.empty', 'No text output.'))}
      </pre>
      {truncated || nonText ? (
        <p className="m-0 border-t border-po-border-soft p-3 text-sm text-po-dim">
          {truncated
            ? t('webComponents.mcpWidget.truncated', 'Preview truncated. Full output remains in the tool result. ')
            : ''}
          {nonText
            ? t('webComponents.mcpWidget.nonTextCount', '{count} non-text content item(s) returned to the agent.', {
                count: nonText,
              })
            : ''}
        </p>
      ) : null}
    </details>
  );
}
