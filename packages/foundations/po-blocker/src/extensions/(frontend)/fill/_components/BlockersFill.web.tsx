import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';

import type { BlockerRequestProps } from '../../../../types/homeBlocker';
import { presentation, useBlockers } from '../_lib/useBlockers';
export function BlockersTile(props: WebPluginSlotProps & BlockerRequestProps) {
  return <Cards {...props} attention={false} />;
}
export function BlockerDecisions(props: WebPluginSlotProps & BlockerRequestProps) {
  return <Cards {...props} attention />;
}
function Cards(props: WebPluginSlotProps & BlockerRequestProps & { attention: boolean }) {
  const t = useT();
  const model = useBlockers(props, props.attention);
  const focus = model.focus;
  if (focus) {
    if (focus.loading) return null;
    const { item, changed } = focus;
    const title = changed
      ? t('blocker.ui.changed', 'This request changed')
      : t('blocker.ui.unavailable', 'This request is unavailable.');
    return (
      <div className="mx-auto max-w-md space-y-4 font-sans text-sm text-po-text">
        <Button variant="ghost" className="min-h-11" onClick={model.back}>
          {t('blocker.ui.back', '← Back to blockers')}
        </Button>
        <section className="space-y-4 rounded-xl border border-po-border bg-po-panel p-4">
          {focus.owner && <p>{focus.owner}</p>}
          {item ? (
            <>
              {item.canResolve && (
                <p className="w-fit rounded-md bg-po-tint-magenta px-2 py-1 font-medium text-po-hi">
                  {t('blocker.ui.needs', 'Needs you')}
                </p>
              )}
              <h1 className="text-xl font-semibold text-po-hi">{item.decision || item.action}</h1>
              <blockquote className="rounded-lg bg-po-bg p-3">
                <p className="mb-2 font-medium">
                  {t('blocker.ui.revision', 'Revision')} {item.revision}
                </p>
                {item.decision && item.action}
              </blockquote>
              {item.impact && <p>{item.impact}</p>}
              <p>
                {t(
                  'blocker.ui.safe',
                  'Opening this request does not approve it. Resolving a blocker is not an approval.',
                )}
              </p>
              {model.notice && <p role="status">{model.notice}</p>}
              {item.canResolve && (
                <Button
                  variant="primary"
                  className="min-h-11 w-full"
                  disabled={model.busy}
                  onClick={() => void model.act(item, 'resolve')}
                >
                  {t('blocker.ui.resolve', 'Resolve')}
                </Button>
              )}
            </>
          ) : (
            <>
              <h1 className="text-xl font-semibold text-po-hi">{title}</h1>
              {changed && (
                <p role="status">
                  {t('blocker.ui.changedBody', 'Nothing was sent. Refresh to review the latest draft.')}
                </p>
              )}
              {model.notice && <p role="status">{model.notice}</p>}
              <Button
                className="min-h-11 w-full"
                variant="primary"
                disabled={model.busy}
                onClick={() => void model.reload()}
              >
                {t('blocker.ui.reload', 'Refresh request')}
              </Button>
            </>
          )}
        </section>
      </div>
    );
  }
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
