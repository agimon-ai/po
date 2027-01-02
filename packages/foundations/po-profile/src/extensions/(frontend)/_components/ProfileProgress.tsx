import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { ProgressProps } from '../../../types/assistantProgress';
import { profileProgressModel } from './profileProgressModel';

export function ProfileProgress(props: ProgressProps) {
  const [expanded, setExpanded] = useState(true);
  const [period, setPeriod] = useState('today');
  const model = profileProgressModel(props, period === 'week', useT());
  return (
    <div className="mx-auto w-full max-w-md space-y-4 text-sm text-po-text">
      <button
        type="button"
        className="w-full space-y-1 rounded-xl border border-po-edge-teal bg-po-tint-teal p-3 text-left"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="flex items-center justify-between gap-2">
          <strong className="break-words text-base text-po-hi">{props.name}</strong>
          {model.attention && <span className="rounded-md bg-po-panel px-2 py-1 font-medium">{model.attention}</span>}
        </span>
        <span className="block">
          {props.role} · {model.summary}
        </span>
      </button>
      {expanded && (
        <section className="space-y-4 rounded-xl border border-po-border bg-po-panel p-4">
          <h2 className="text-lg font-semibold text-po-hi">
            {props.name} · {props.role}
          </h2>
          {model.requests.map((item, index) => (
            <div key={item.key} className="space-y-2 rounded-lg bg-po-tint-magenta p-3">
              <h3 className="break-words font-semibold text-po-hi">{item.title}</h3>
              {item.detail && <p>{item.detail}</p>}
              {item.open && (
                <Button variant={index === 0 ? 'primary' : 'subtle'} className="min-h-11 w-full" onClick={item.open}>
                  {item.label}
                </Button>
              )}
            </div>
          ))}
          {model.counts && (
            <>
              <div role="group" aria-label={model.period} className="flex gap-1">
                {model.periods.map((option) => (
                  <Button
                    key={option.value}
                    className="min-h-11 flex-1 aria-pressed:bg-po-tint-teal aria-pressed:underline"
                    variant={period === option.value ? 'subtle' : 'ghost'}
                    aria-pressed={period === option.value}
                    onClick={() => setPeriod(option.value)}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
              <dl aria-live="polite" className="grid grid-cols-2 gap-3">
                <div>
                  <dt>{model.completed}</dt>
                  <dd className="text-2xl font-semibold text-po-hi">{model.counts.completedTasks}</dd>
                </div>
                <div>
                  <dt>{model.credits}</dt>
                  <dd className="text-2xl font-semibold text-po-hi">{model.counts.verifiedRoutineCredits}</dd>
                </div>
              </dl>
              <p>{model.work}</p>
            </>
          )}
          {model.objective && (
            <div className="space-y-1 border-t border-po-border pt-3">
              <h3 className="font-semibold text-po-hi">{model.objectiveTitle}</h3>
              <p>{model.objective}</p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
