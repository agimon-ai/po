import { useLocale } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  CloseIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import {
  CRON_PRESETS,
  INTERVAL_PRESETS,
  describeCronExpression,
  describeIntervalSeconds,
  timeZones,
  type CalendarEditor,
} from '../../_lib/calendarEditor';
import { calendarLabel } from '../../_lib/calendarView';

export function EventSheetTarget({
  fixture,
  editor,
  delay: delayOverride,
  initialLevel = 'Session',
  initialSchedule = 'Once',
  initialTarget = 'New session',
  invalid = false,
  edit = false,
}: {
  fixture: { timezone: string; workspace: string; session: string };
  editor?: CalendarEditor;
  delay?: {
    seconds: string;
    onChange: (seconds: string) => void;
    error?: string;
  };
  initialLevel?: string;
  initialSchedule?: string;
  initialTarget?: string;
  invalid?: boolean;
  edit?: boolean;
}) {
  const locale = useLocale();
  const t = useT();
  const [level, setLevel] = useState(editor?.owner ?? initialLevel);
  const [localSchedule, setSchedule] = useState(initialSchedule);
  const [localTarget, setTarget] = useState(initialTarget);
  const [localCron, setLocalCron] = useState('0 9 * * 1-5');
  const [localSeconds, setLocalSeconds] = useState('300');
  const [localExecution, setLocalExecution] = useState<'Prompt' | 'Workflow'>('Prompt');
  const delay =
    delayOverride ??
    (editor
      ? {
          seconds: editor.fields.delay ?? '0',
          onChange: (value: string) => editor.set('delay', value),
        }
      : undefined);
  const [advancedOpen, setAdvancedOpen] = useState(
    () => Boolean(delay?.error) || Number(delay?.seconds ?? 0) > 0 || invalid,
  );
  const schedule = editor?.fields.kind ?? localSchedule;
  const target = editor?.fields.targetKind ?? localTarget;
  const cronExpr = editor ? editor.fields.expr : localCron;
  const intervalSeconds = editor ? editor.fields.seconds : localSeconds;
  const executionKind = editor?.fields.executionKind ?? localExecution;
  const selectedChoice = editor?.choices.find((choice) => choice.id === editor.fields.targetId);
  const intervalSummary = describeIntervalSeconds(intervalSeconds, locale, t);
  const ownerSummary =
    level === 'Session'
      ? t('calendar.ui.sessionOwner', 'Session · {session}', { session: fixture.session })
      : level === 'Workspace'
        ? t('calendar.ui.workspaceOwner', 'Workspace · {workspace}', { workspace: fixture.workspace })
        : t('calendar.ui.hostAllWorkspaces', 'Host · All workspaces');

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        editor?.save();
      }}
      aria-label={edit ? t('calendar.ui.editEvent', 'Edit event') : t('calendar.ui.newEvent', 'New event')}
      className="mx-auto flex max-h-[88vh] w-full max-w-lg flex-col bg-po-panel font-sans text-base text-po-text"
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-po-border-soft px-5 py-3.5">
        <h1 className="text-lg font-semibold text-po-hi">
          {edit ? t('calendar.ui.editEvent', 'Edit event') : t('calendar.ui.newEvent', 'New event')}
        </h1>
        {editor ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('calendar.ui.closeEventEditor', 'Close event editor')}
            disabled={editor.busy}
            onClick={() => editor.close()}
          >
            <CloseIcon className="size-4" aria-hidden="true" />
          </Button>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="event-title">{t('calendar.ui.title', 'Title')}</Label>
          <Input
            id="event-title"
            placeholder={t('calendar.ui.eGMorningPrTriage', 'e.g. Morning PR triage')}
            defaultValue={editor ? undefined : 'Prepare release notes'}
            value={editor?.fields.title}
            onChange={(event) => editor?.set('title', event.target.value)}
            required
          />
        </div>

        {editor?.execution ? (
          <div className="rounded-md border border-po-border-soft bg-po-deep/40 px-3 py-2 text-sm text-po-dim">
            {editor.execution} {t('calendar.ui.readOnly', '(read-only)')}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {!edit && editor ? (
              <Tabs
                value={executionKind}
                onValueChange={(value) => {
                  const next = value === 'Workflow' ? 'Workflow' : 'Prompt';
                  setLocalExecution(next);
                  editor.set('executionKind', next);
                  if (next === 'Workflow' && target !== 'New session') {
                    setTarget('New session');
                    editor.set('targetKind', 'New session');
                  }
                }}
              >
                <TabsList aria-label={t('calendar.ui.eventActionType', 'Event action type')}>
                  <TabsTrigger value="Prompt">{t('calendar.ui.prompt', 'Prompt')}</TabsTrigger>
                  <TabsTrigger value="Workflow">{t('calendar.ui.workflow', 'Workflow')}</TabsTrigger>
                </TabsList>
              </Tabs>
            ) : null}
            {executionKind === 'Workflow' && !edit ? (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="event-workflow">{t('calendar.ui.workflowKey', 'Workflow key')}</Label>
                  <Input
                    id="event-workflow"
                    className="font-mono"
                    // no-untranslated-jsx: ignore - Example workflow filename, not prose.
                    placeholder="release-notes.workflow.yml"
                    aria-describedby="event-workflow-help"
                    value={editor?.fields.workflowKey ?? ''}
                    onChange={(event) => editor?.set('workflowKey', event.target.value)}
                    required
                  />
                  <p id="event-workflow-help" className="text-sm text-po-dim">
                    {t(
                      'calendar.ui.workflowKeyHelp',
                      'The workflow file name in this repository, for example release-notes.workflow.yml.',
                    )}
                  </p>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="event-prompt">{t('calendar.ui.launchNoteOptional', 'Launch note (optional)')}</Label>
                  <Textarea
                    id="event-prompt"
                    rows={2}
                    placeholder={t(
                      'calendar.ui.optionalInstructionsPassedToTheWorkflowLaunch',
                      'Optional instructions passed to the workflow launch',
                    )}
                    value={editor?.fields.prompt}
                    onChange={(event) => editor?.set('prompt', event.target.value)}
                  />
                </div>
              </>
            ) : (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="event-prompt">{t('calendar.ui.whatShouldPoDo', 'What should Po do?')}</Label>
                <Textarea
                  id="event-prompt"
                  rows={3}
                  placeholder={t('calendar.ui.describeTheTaskPoShouldRun', 'Describe the task Po should run...')}
                  defaultValue={
                    editor
                      ? undefined
                      : 'Review changes since the last release and draft concise release notes. Ask before publishing.'
                  }
                  value={editor?.fields.prompt}
                  onChange={(event) => editor?.set('prompt', event.target.value)}
                  required
                />
              </div>
            )}
          </div>
        )}

        {editor?.assignment ? (
          <p className="text-sm text-po-dim">
            {t('calendar.ui.agentAssignmentReadOnly', 'Agent setup (read-only): {assignment}', {
              assignment: editor.assignment,
            })}
          </p>
        ) : null}

        <fieldset className="flex flex-col gap-3">
          <legend className="mb-1.5 text-sm font-medium text-po-hi">{t('calendar.ui.schedule', 'Schedule')}</legend>
          <Tabs
            value={schedule}
            onValueChange={(v) => {
              setSchedule(v);
              editor?.set('kind', v);
            }}
          >
            <TabsList aria-label={t('calendar.ui.scheduleType', 'Schedule type')}>
              {['Once', 'Interval', 'Cron'].map((value) => (
                <TabsTrigger key={value} value={value}>
                  {calendarLabel(value, t)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {schedule === 'Once' ? (
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="event-date">{t('calendar.ui.date', 'Date')}</Label>
                <Input
                  className="w-full"
                  id="event-date"
                  type="date"
                  defaultValue={editor ? undefined : '2026-10-22'}
                  value={editor?.fields.date}
                  onChange={(event) => editor?.set('date', event.target.value)}
                  required
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="event-time">{t('calendar.ui.time', 'Time')}</Label>
                <Input
                  className="w-full"
                  id="event-time"
                  type="time"
                  defaultValue={editor ? undefined : '14:30'}
                  value={editor?.fields.time}
                  onChange={(event) => editor?.set('time', event.target.value)}
                  required
                />
              </div>
            </div>
          ) : schedule === 'Interval' ? (
            <div className="flex flex-col gap-2">
              <fieldset className="flex flex-wrap gap-1.5">
                <legend className="sr-only">{t('calendar.ui.intervalPresets', 'Interval presets')}</legend>
                {INTERVAL_PRESETS.map((preset) => (
                  <Button
                    key={preset.seconds}
                    type="button"
                    size="xs"
                    variant={intervalSeconds === preset.seconds ? 'primary' : 'outline'}
                    onClick={() => {
                      setLocalSeconds(preset.seconds);
                      editor?.set('seconds', preset.seconds);
                    }}
                  >
                    {calendarLabel(preset.label, t)}
                  </Button>
                ))}
              </fieldset>
              <div className="flex flex-col gap-1">
                <Label htmlFor="event-interval">{t('calendar.ui.everySeconds', 'Every (seconds)')}</Label>
                <Input
                  className="w-full"
                  id="event-interval"
                  type="number"
                  min={30}
                  max={3600}
                  defaultValue={editor ? undefined : 300}
                  value={editor?.fields.seconds}
                  onChange={(event) => {
                    setLocalSeconds(event.target.value);
                    editor?.set('seconds', event.target.value);
                  }}
                />
                <p className="text-sm text-po-dim">
                  {intervalSummary ? `${intervalSummary}. ` : t('calendar.ui.intervalBounds', '30 to 3,600 seconds. ')}
                  {Number(delay?.seconds) > 0
                    ? t('calendar.ui.delayAlsoAppliesToTheFirstRun', 'Delay also applies to the first run.')
                    : t('calendar.ui.firstRunStartsNow', 'First run starts now.')}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <fieldset className="flex flex-wrap gap-1.5">
                <legend className="sr-only">{t('calendar.ui.recurrencePresets', 'Recurrence presets')}</legend>
                {CRON_PRESETS.map((preset) => (
                  <Button
                    key={preset.expr}
                    type="button"
                    size="xs"
                    variant={cronExpr.trim() === preset.expr ? 'primary' : 'outline'}
                    onClick={() => {
                      setLocalCron(preset.expr);
                      editor?.set('expr', preset.expr);
                    }}
                  >
                    {calendarLabel(preset.label, t)}
                  </Button>
                ))}
              </fieldset>
              <div className="flex flex-col gap-1">
                <Label htmlFor="event-cron">{t('calendar.ui.cronExpression', 'Cron expression')}</Label>
                <Input
                  className="font-mono"
                  id="event-cron"
                  defaultValue={editor ? undefined : '0 9 * * 1-5'}
                  value={editor?.fields.expr}
                  onChange={(event) => {
                    setLocalCron(event.target.value);
                    editor?.set('expr', event.target.value);
                  }}
                />
                <p className="text-sm text-po-dim">{describeCronExpression(cronExpr, locale, t)}</p>
              </div>
            </div>
          )}
        </fieldset>

        <fieldset className="flex flex-col gap-2.5">
          <legend className="mb-1 text-sm font-medium text-po-hi">{t('calendar.ui.runIn', 'Run in')}</legend>
          <Tabs
            value={target}
            onValueChange={(v) => {
              setTarget(v);
              editor?.set('targetKind', v);
            }}
          >
            <TabsList aria-label={t('calendar.ui.runIn', 'Run in')}>
              {['New session', 'Existing session'].map((value) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  disabled={value === 'Existing session' && executionKind === 'Workflow' && !edit}
                >
                  {calendarLabel(value, t)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="flex flex-col gap-1">
            <Label htmlFor="event-target">
              {target === 'New session' ? t('calendar.ui.workspace', 'Workspace') : t('calendar.ui.session', 'Session')}
            </Label>
            {editor ? (
              <Select
                value={editor.fields.targetId || undefined}
                onValueChange={(value) => editor.set('targetId', value)}
              >
                <SelectTrigger
                  id="event-target"
                  aria-label={t('calendar.ui.eventTarget', 'Event target')}
                  className="w-full"
                >
                  <SelectValue placeholder={t('calendar.ui.chooseATarget', 'Choose a target')}>
                    {selectedChoice?.name}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {editor.choices.map((choice) => (
                    <SelectItem key={choice.id} value={choice.id}>
                      {choice.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Button type="button" variant="outline" className="w-full justify-start" id="event-target">
                {target === 'New session' ? fixture.workspace : fixture.session}
              </Button>
            )}
          </div>
          <p className="text-sm text-po-dim">
            {target === 'New session'
              ? t('calendar.ui.startsAFreshSessionForEachRun', 'Starts a fresh session for each run.')
              : t(
                  'calendar.ui.wakesThisSessionIfAsleepThenDeliversThePrompt',
                  'Wakes this session if asleep, then delivers the prompt.',
                )}
          </p>
        </fieldset>

        {editor ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-po-border-soft bg-po-deep/30 px-3 py-2 text-sm">
            <span className="text-po-dim">{t('calendar.ui.belongsToText', 'Belongs to')}</span>
            <span className="truncate font-medium text-po-hi">{ownerSummary}</span>
          </div>
        ) : (
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium text-po-hi">
              {t('calendar.ui.belongsToText', 'Belongs to')}
            </legend>
            <Tabs value={level} onValueChange={setLevel}>
              <TabsList aria-label={t('calendar.ui.eventOwnerLevel', 'Event owner level')}>
                {['Session', 'Workspace', 'Global'].map((value) => (
                  <TabsTrigger key={value} value={value}>
                    {calendarLabel(value, t)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <p className="mt-1.5 text-sm text-po-dim">{ownerSummary}</p>
          </fieldset>
        )}

        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="border-t border-po-border-soft pt-2">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full justify-between px-1 text-po-dim hover:text-po-hi"
            >
              <span>{t('calendar.ui.advancedOptions', 'Advanced options')}</span>
              <ChevronDownIcon
                className={`size-4 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-3 pt-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="event-timezone">{t('calendar.ui.timezone', 'Timezone')}</Label>
              <Select
                value={editor ? editor.fields.tz : undefined}
                defaultValue={editor ? undefined : fixture.timezone}
                onValueChange={(value) => editor?.set('tz', value)}
              >
                <SelectTrigger id="event-timezone" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {timeZones(editor?.fields.tz ?? fixture.timezone).map((zone) => (
                    <SelectItem key={zone} value={zone}>
                      {zone}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {delay ? (
              <div className="flex flex-col gap-1">
                <Label htmlFor="event-random-delay">
                  {t('calendar.ui.randomDelayUpToSeconds', 'Random delay, up to (seconds)')}
                </Label>
                <Input
                  className="w-full"
                  id="event-random-delay"
                  type="number"
                  min={0}
                  max={3600}
                  value={delay.seconds}
                  aria-invalid={delay.error ? true : undefined}
                  aria-describedby={delay.error ? 'event-delay-help event-delay-error' : 'event-delay-help'}
                  onChange={(event) => delay.onChange(event.target.value)}
                />
                <p id="event-delay-help" className="text-sm text-po-dim">
                  {t('calendar.ui.0MeansNoDelay', '0 means no delay.')}{' '}
                  {schedule === 'Interval'
                    ? t('calendar.ui.useLessThanTheInterval2', 'Use less than the interval.')
                    : t('calendar.ui.upTo60Minutes2', 'Up to 60 minutes.')}
                  {schedule === 'Cron'
                    ? t('calendar.ui.beforeNextRun', ' Each run starts before the next scheduled time.')
                    : ''}
                </p>
                {delay.error ? (
                  <p id="event-delay-error" role="alert" className="text-sm text-po-red">
                    {delay.error}
                  </p>
                ) : null}
              </div>
            ) : null}
            <p className="text-sm text-po-dim">
              {t(
                'calendar.ui.missedRunsWhilePoIsOfflineAreSkippedNoCatchUpBurst',
                'Missed runs while Po is offline are skipped (no catch-up burst).',
              )}
            </p>
          </CollapsibleContent>
        </Collapsible>

        {invalid || editor?.error ? (
          <p role="alert" className="text-sm text-po-red">
            {editor?.error ??
              t('calendar.ui.futureTimeNotSaved', 'Choose a time in the future. Your event has not been saved.')}
          </p>
        ) : null}
      </div>

      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-po-border-soft bg-po-panel px-5 py-3">
        <Button type="button" variant="ghost" onClick={() => editor?.close()}>
          {t('calendar.ui.cancel', 'Cancel')}
        </Button>
        <Button type="submit" variant="primary" disabled={editor?.busy}>
          {edit ? t('calendar.ui.saveChanges', 'Save changes') : t('calendar.ui.scheduleEvent', 'Schedule event')}
        </Button>
      </footer>
    </form>
  );
}
