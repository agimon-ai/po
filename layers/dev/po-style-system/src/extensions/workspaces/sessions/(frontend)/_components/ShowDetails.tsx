import { useT } from '@agimon-ai/po-core/web';
import { cn } from '@agimon-ai/po-web-components';

/** The raw diagnostic behind a friendly problem message: closed until the person asks for it. */
export function ShowDetails({ detail, className }: { detail: string | undefined; className?: string }) {
  const t = useT();
  if (!detail) return null;
  return (
    <details className={cn('min-w-0 text-sm', className)}>
      <summary className="inline-flex min-h-11 cursor-pointer items-center rounded-sm text-po-dim focus-visible:outline-2 focus-visible:outline-po-green [@media(pointer:fine)]:min-h-8">
        {t('styleSystem.ui.showDetails', 'Show details')}
      </summary>
      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-po-border bg-po-panel p-2 text-left font-mono text-xs text-po-text select-text">
        {detail}
      </pre>
    </details>
  );
}
