import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';

import { presentation, useBlockers } from '../_lib/useBlockers';
export function BlockersTile(props: WebPluginSlotProps) {
  return <Cards {...props} attention={false} />;
}
export function BlockerDecisions(props: WebPluginSlotProps) {
  return <Cards {...props} attention />;
}
function Cards(props: WebPluginSlotProps & { attention: boolean }) {
  const t = useT();
  const model = useBlockers(props, props.attention);
  if (!props.attention && model.items.length === 0) return null;
  return (
    <>
      {model.warning && (
        <>
          <p>{model.warning}</p>
          <Button className="min-h-11" onClick={() => void model.refresh()} disabled={model.busy} variant="outline">
            {t('blocker.ui.refresh', 'Refresh')}
          </Button>
        </>
      )}
      {model.notice && <p>{model.notice}</p>}
      {model.items.map((item) => {
        const view = presentation(item);
        const expanded = model.details?.id === item.id;
        return (
          <section key={item.id} className="space-y-2 rounded-xl border border-po-border bg-po-panel p-4">
            <h2 className="font-semibold">{view.heading}</h2>
            {view.impact && <p>{view.impact}</p>}
            {!props.attention && (
              <>
                <p className="text-po-dim">{view.summary}</p>
                <p className="text-po-dim">{view.retry}</p>
              </>
            )}
            {expanded && <p>{model.details?.lines.join('\n') || t('blocker.ui.empty', 'No activity yet.')}</p>}
            <Button
              className="min-h-11"
              onClick={() => void model.act(item, 'details')}
              disabled={model.busy}
              variant="outline"
            >
              {expanded ? t('blocker.ui.hide', 'Hide details') : t('blocker.ui.details', 'Details')}
            </Button>
            {expanded && item.canRetry && (
              <Button
                className="min-h-11"
                onClick={() => void model.act(item, 'retryNow')}
                disabled={model.busy}
                variant="outline"
              >
                {t('blocker.ui.retry', 'Retry now')}
              </Button>
            )}
            {expanded && item.canResolve && (
              <Button
                className="min-h-11"
                onClick={() => void model.act(item, 'resolve')}
                disabled={model.busy}
                variant="primary"
              >
                {t('blocker.ui.resolve', 'Resolve')}
              </Button>
            )}
          </section>
        );
      })}
    </>
  );
}
