import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';

import { useTaskRun, type TaskRunProps } from './useTaskRun';
export function TaskRunView(props: TaskRunProps) {
  const t = useT();
  const { agent, status, failed, draft, lines } = useTaskRun(props, t);
  return (
    <div className="h-full overflow-y-auto break-words">
      <section className="mx-auto flex w-full max-w-lg flex-col gap-4 rounded-xl border border-po-border bg-po-panel p-5 text-base text-po-text">
        <header className="flex items-center gap-3">
          <Button
            variant="ghost"
            aria-label={t('team.ui.taskRunBack', 'Back to task')}
            onClick={props.onBack}
            className="min-h-11 min-w-11"
          >
            ‹
          </Button>
          <h2 className="text-lg font-semibold text-po-hi">{agent}</h2>
        </header>
        <p className="text-sm font-semibold text-po-dim">{status}</p>
        <h3 className="text-lg font-semibold text-po-hi">{props.task.title}</h3>
        {failed ? (
          <>
            <p className="text-po-red">×　{t('team.ui.taskRunFailed', 'Run failed')}</p>
            <p>{t('team.ui.taskRunGuidance', 'Ask Po to review what happened before trying again.')}</p>
            {draft && (
              <Button onClick={draft} variant="outline" className="min-h-11 w-full">
                {t('team.ui.taskRunFollowUp', 'Draft follow-up')}　›
              </Button>
            )}
          </>
        ) : (
          lines.map((line, i) => <p key={i}>{line}</p>)
        )}
      </section>
      {props.onThread && (
        <Button variant="ghost" className="mx-auto flex min-h-11" onClick={props.onThread}>
          {t('team.ui.taskRunThread', 'Open conversation')}
        </Button>
      )}
    </div>
  );
}
