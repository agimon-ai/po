import { useT } from '@agimon-ai/po-core/web';
import { Button, Input, Label } from '@agimon-ai/po-web-components';
import { useId, useState } from 'react';

import { parseWakeMinutes } from '../../stores/useAssistantWake';

export function WakePeriodView({
  summary,
  help,
  minutes,
  override,
  busy = false,
  error,
  save,
  initialOpen = false,
}: {
  summary: string;
  help: string;
  minutes: number;
  override: boolean;
  busy?: boolean;
  error?: string;
  save: (ms: number | null) => Promise<boolean>;
  initialOpen?: boolean;
}) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(initialOpen);
  const [draft, setDraft] = useState(String(minutes));
  const value = parseWakeMinutes(draft);
  const message =
    open && value === undefined ? t('webDashboard.wake.invalid', 'Enter a whole number from 15 to 10,080.') : error;
  const apply = async (ms: number | null) => {
    if (await save(ms)) setOpen(false);
  };
  return (
    <section
      aria-label={t('webDashboard.wake.title', 'Wake period')}
      className="flex flex-col gap-3 border-b border-po-border-soft px-5 py-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="font-medium text-po-hi">{t('webDashboard.wake.title', 'Wake period')}</h3>
          <p className="text-sm text-po-dim">{summary}</p>
        </div>
        {!open ? (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setDraft(String(minutes));
              setOpen(true);
            }}
          >
            {t('webDashboard.common.change', 'Change')}
          </Button>
        ) : null}
      </div>
      {open ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (value !== undefined && !busy) void apply(value);
          }}
        >
          <p className="text-sm text-po-dim">
            {t(
              'webDashboard.wake.description',
              'How long Po waits between check-ins and how far ahead it looks for scheduled work. Upcoming work can skip a check-in without changing when events run.',
            )}
          </p>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id}>{t('webDashboard.wake.period', 'Period (minutes)')}</Label>
            <Input
              id={id}
              type="number"
              min={15}
              max={10080}
              value={draft}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
              aria-describedby={`${id}-help`}
            />
            <p id={`${id}-help`} className="text-sm text-po-dim">
              {help}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" disabled={busy || value === undefined}>
              {t('webDashboard.common.save', 'Save')}
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              {t('webDashboard.common.cancel', 'Cancel')}
            </Button>
          </div>
        </form>
      ) : null}
      {message ? (
        <p role="alert" className="text-sm text-po-red">
          {message}
        </p>
      ) : null}
      {override ? (
        <Button type="button" variant="ghost" className="self-start" disabled={busy} onClick={() => void apply(null)}>
          {t('webDashboard.wake.reset', 'Reset to profile')}
        </Button>
      ) : null}
    </section>
  );
}
