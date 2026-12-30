import { useLocale } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Input,
  Label,
  Select,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';

import {
  CRON_PRESETS,
  INTERVAL_PRESETS,
  describeCronExpression,
  describeIntervalSeconds,
  timeZones,
  type CalendarEditor,
} from '../../_lib/calendarEditor';
import { calendarStyles as s } from '../../_lib/calendarStyles.native';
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
  pinnedActions = false,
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
  /** The host sheet pins EventSheetActions in its footer, so the body leaves them out. */
  pinnedActions?: boolean;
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
  const schedule = editor?.fields.kind ?? localSchedule;
  // Delay and timezone are rarely changed; they open by themselves when they hold a value or an error.
  const [advancedOpen, setAdvancedOpen] = useState(
    () => Boolean(delay?.error) || Number(delay?.seconds ?? 0) > 0 || invalid,
  );
  const target = editor?.fields.targetKind ?? localTarget;
  const cronExpr = editor ? editor.fields.expr : localCron;
  const intervalSeconds = editor ? editor.fields.seconds : localSeconds;
  const executionKind = editor?.fields.executionKind ?? localExecution;
  const intervalSummary = describeIntervalSeconds(intervalSeconds, locale, t);
  const ownerSummary =
    level === 'Session'
      ? t('calendar.ui.sessionOwner', 'Session · {session}', { session: fixture.session })
      : level === 'Workspace'
        ? t('calendar.ui.workspaceOwner', 'Workspace · {workspace}', { workspace: fixture.workspace })
        : t('calendar.ui.hostAllWorkspaces', 'Host · All workspaces');
  return (
    <View style={s.content}>
      <View style={s.stack}>
        <Text accessibilityRole="header" style={s.title}>
          {edit ? t('calendar.ui.editEvent', 'Edit event') : t('calendar.ui.newEvent', 'New event')}
        </Text>
      </View>
      <View style={s.stack}>
        <Label>{t('calendar.ui.title', 'Title')}</Label>
        <Input
          accessibilityLabel={t('calendar.ui.title', 'Title')}
          defaultValue={editor ? undefined : 'Prepare release notes'}
          value={editor?.fields.title}
          onChangeText={(value) => editor?.set('title', value)}
        />
      </View>
      {editor?.execution ? (
        <Text style={s.meta}>
          {editor.execution} {t('calendar.ui.readOnly', '(read-only)')}
        </Text>
      ) : (
        <View style={s.stack}>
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
              <TabsList>
                <TabsTrigger value="Prompt" style={{ minHeight: 44 }}>
                  {t('calendar.ui.prompt', 'Prompt')}
                </TabsTrigger>
                <TabsTrigger value="Workflow" style={{ minHeight: 44 }}>
                  {t('calendar.ui.workflow', 'Workflow')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}
          {executionKind === 'Workflow' && !edit ? (
            <>
              <Label>{t('calendar.ui.workflowKey', 'Workflow key')}</Label>
              <Input
                accessibilityLabel={t('calendar.ui.workflowKey', 'Workflow key')}
                value={editor?.fields.workflowKey ?? ''}
                onChangeText={(value) => editor?.set('workflowKey', value)}
              />
              <Text style={s.meta}>
                {t(
                  'calendar.ui.workflowKeyHelp',
                  'The workflow file name in this repository, for example release-notes.workflow.yml.',
                )}
              </Text>
              <Label>{t('calendar.ui.launchNoteOptional', 'Launch note (optional)')}</Label>
              <Textarea
                accessibilityLabel={t('calendar.ui.launchNote', 'Launch note')}
                value={editor?.fields.prompt}
                onChangeText={(value) => editor?.set('prompt', value)}
              />
            </>
          ) : (
            <>
              <Label>{t('calendar.ui.whatShouldPoDo', 'What should Po do?')}</Label>
              <Textarea
                accessibilityLabel={t('calendar.ui.whatShouldPoDo', 'What should Po do?')}
                defaultValue={
                  editor
                    ? undefined
                    : 'Review changes since the last release and draft concise release notes. Ask before publishing.'
                }
                value={editor?.fields.prompt}
                onChangeText={(value) => editor?.set('prompt', value)}
              />
            </>
          )}
        </View>
      )}
      {editor?.assignment ? (
        <Text style={s.meta}>
          {t('calendar.ui.agentAssignmentReadOnly', 'Agent setup (read-only): {assignment}', {
            assignment: editor.assignment,
          })}
        </Text>
      ) : null}
      {editor ? (
        <Text style={s.meta}>{t('calendar.ui.ownerCaption', 'Belongs to · {owner}', { owner: ownerSummary })}</Text>
      ) : (
        <View style={s.stack}>
          <Label>{t('calendar.ui.belongsToText', 'Belongs to')}</Label>
          <Tabs value={level} onValueChange={setLevel}>
            <TabsList>
              {['Session', 'Workspace', 'Global'].map((value) => (
                <TabsTrigger key={value} value={value} style={{ minHeight: 44 }}>
                  {calendarLabel(value, t)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <Text style={s.meta}>{ownerSummary}</Text>
        </View>
      )}
      <View style={s.stack}>
        <Label>{t('calendar.ui.schedule', 'Schedule')}</Label>
        <Tabs
          value={schedule}
          onValueChange={(v) => {
            setSchedule(v);
            editor?.set('kind', v);
          }}
        >
          <TabsList>
            {['Once', 'Interval', 'Cron'].map((value) => (
              <TabsTrigger key={value} value={value} style={{ minHeight: 44 }}>
                {calendarLabel(value, t)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {schedule === 'Once' ? (
          <View style={s.row}>
            <View style={[s.stack, s.grow]}>
              <Label>{t('calendar.ui.date', 'Date')}</Label>
              <Input
                accessibilityLabel={t('calendar.ui.dateYearMonthDay', 'Date, year-month-day')}
                defaultValue={editor ? undefined : '2026-10-22'}
                value={editor?.fields.date}
                onChangeText={(value) => editor?.set('date', value)}
              />
            </View>
            <View style={[s.stack, s.grow]}>
              <Label>{t('calendar.ui.time', 'Time')}</Label>
              <Input
                accessibilityLabel={t('calendar.ui.timeHoursAndMinutes', 'Time, hours and minutes')}
                defaultValue={editor ? undefined : '14:30'}
                value={editor?.fields.time}
                onChangeText={(value) => editor?.set('time', value)}
              />
            </View>
          </View>
        ) : schedule === 'Interval' ? (
          <View style={s.stack}>
            <View style={s.row}>
              {INTERVAL_PRESETS.map((preset) => (
                <Button
                  key={preset.seconds}
                  size="xs"
                  variant={intervalSeconds === preset.seconds ? 'primary' : 'outline'}
                  onPress={() => {
                    setLocalSeconds(preset.seconds);
                    editor?.set('seconds', preset.seconds);
                  }}
                >
                  {calendarLabel(preset.label, t)}
                </Button>
              ))}
            </View>
            <Label>{t('calendar.ui.everySeconds', 'Every (seconds)')}</Label>
            <Input
              accessibilityLabel={t('calendar.ui.everySecondsText', 'Every, seconds')}
              keyboardType="number-pad"
              defaultValue={editor ? undefined : '300'}
              value={editor?.fields.seconds}
              onChangeText={(value) => {
                setLocalSeconds(value);
                editor?.set('seconds', value);
              }}
            />
            <Text style={s.meta}>
              {intervalSummary ? `${intervalSummary}. ` : t('calendar.ui.intervalBounds', '30 to 3,600 seconds. ')}
              {Number(delay?.seconds) > 0
                ? t('calendar.ui.delayAlsoAppliesToTheFirstRun', 'Delay also applies to the first run.')
                : t('calendar.ui.firstRunStartsNow', 'First run starts now.')}
            </Text>
          </View>
        ) : (
          <View style={s.stack}>
            <View style={s.row}>
              {CRON_PRESETS.map((preset) => (
                <Button
                  key={preset.expr}
                  size="xs"
                  variant={cronExpr.trim() === preset.expr ? 'primary' : 'outline'}
                  onPress={() => {
                    setLocalCron(preset.expr);
                    editor?.set('expr', preset.expr);
                  }}
                >
                  {calendarLabel(preset.label, t)}
                </Button>
              ))}
            </View>
            <Label>{t('calendar.ui.cronExpression', 'Cron expression')}</Label>
            <Input
              accessibilityLabel={t('calendar.ui.cronExpression', 'Cron expression')}
              defaultValue={editor ? undefined : '0 9 * * 1-5'}
              value={editor?.fields.expr}
              onChangeText={(value) => {
                setLocalCron(value);
                editor?.set('expr', value);
              }}
            />
            <Text style={s.meta}>{describeCronExpression(cronExpr, locale, t)}</Text>
          </View>
        )}
        <Button
          variant="ghost"
          accessibilityState={{ expanded: advancedOpen }}
          onPress={() => setAdvancedOpen((open) => !open)}
        >
          {t('calendar.ui.advancedOptions', 'Advanced options')}
          {advancedOpen ? <ChevronUpIcon size={16} /> : <ChevronDownIcon size={16} />}
        </Button>
        {advancedOpen && delay ? (
          <View style={s.stack}>
            <Label>{t('calendar.ui.randomDelayUpToSeconds', 'Random delay, up to (seconds)')}</Label>
            <Input
              accessibilityLabel={t('calendar.ui.randomDelayUpToSeconds', 'Random delay, up to (seconds)')}
              accessibilityHint={
                schedule === 'Interval'
                  ? t('calendar.ui.useLessThanTheInterval', 'Use less than the interval')
                  : t('calendar.ui.upTo60Minutes', 'Up to 60 minutes')
              }
              keyboardType="number-pad"
              value={delay.seconds}
              onChangeText={delay.onChange}
            />
            <Text style={s.meta}>
              {t('calendar.ui.0MeansNoDelay', '0 means no delay.')}{' '}
              {schedule === 'Interval'
                ? t('calendar.ui.useLessThanTheInterval2', 'Use less than the interval.')
                : t('calendar.ui.upTo60Minutes2', 'Up to 60 minutes.')}
              {schedule === 'Cron'
                ? t('calendar.ui.beforeNextRun', ' Each run starts before the next scheduled time.')
                : ''}
            </Text>
            {delay.error ? (
              <Text accessibilityRole="alert" style={[s.body, s.red]}>
                {delay.error}
              </Text>
            ) : null}
          </View>
        ) : null}
        {advancedOpen ? (
          <View style={s.stack}>
            <Label>{t('calendar.ui.timezone', 'Timezone')}</Label>
            <Select
              title={t('calendar.ui.timezone', 'Timezone')}
              searchPlaceholder={t('calendar.ui.searchTimezones', 'Search time zones')}
              value={editor?.fields.tz ?? fixture.timezone}
              options={timeZones(editor?.fields.tz ?? fixture.timezone).map((zone) => ({ value: zone, label: zone }))}
              onValueChange={(value) => editor?.set('tz', value)}
            />
          </View>
        ) : null}
        {invalid || editor?.error ? (
          <Text accessibilityRole="alert" style={[s.body, s.red]}>
            {editor?.error ??
              t('calendar.ui.futureTimeNotSaved', 'Choose a time in the future. Your event has not been saved.')}
          </Text>
        ) : null}
      </View>
      <View style={s.stack}>
        <Label>{t('calendar.ui.runIn', 'Run in')}</Label>
        <Tabs
          value={target}
          onValueChange={(v) => {
            setTarget(v);
            editor?.set('targetKind', v);
          }}
        >
          <TabsList>
            {['New session', 'Existing session'].map((value) => (
              <TabsTrigger
                key={value}
                value={value}
                style={{ minHeight: 44 }}
                disabled={value === 'Existing session' && executionKind === 'Workflow' && !edit}
              >
                {calendarLabel(value, t)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Label>
          {target === 'New session' ? t('calendar.ui.workspace', 'Workspace') : t('calendar.ui.session', 'Session')}
        </Label>
        {editor ? (
          <View style={s.stack}>
            {editor.choices.map((choice) => (
              <Button
                key={choice.id}
                accessibilityState={{
                  selected: editor.fields.targetId === choice.id,
                }}
                onPress={() => editor.set('targetId', choice.id)}
              >
                {choice.name}
                {editor.fields.targetId === choice.id ? <CheckIcon size={14} /> : null}
              </Button>
            ))}
          </View>
        ) : (
          <Button>{target === 'New session' ? fixture.workspace : fixture.session}</Button>
        )}
        <Text style={s.meta}>
          {target === 'New session'
            ? t(
                'calendar.ui.aFreshSessionEachRunWorkflowSessionsStayOpen',
                'A fresh session each run. Workflow sessions stay open.',
              )
            : t(
                'calendar.ui.poWakesThisSessionIfItIsAsleepThenDeliversYourPrompt',
                'Po wakes this session if it is asleep, then delivers your prompt.',
              )}
        </Text>
      </View>
      <Text style={s.meta}>
        {t(
          'calendar.ui.ifPoIsOfflineTheMissedRunIsSkippedNoCatchUpBurst',
          'If Po is offline, the missed run is skipped. No catch-up burst.',
        )}
      </Text>
      {pinnedActions ? null : <EventSheetActions editor={editor} edit={edit} />}
    </View>
  );
}

/** Cancel and save; a host sheet pins these in its footer so they never scroll off a phone screen. */
export function EventSheetActions({ editor, edit = false }: { editor?: CalendarEditor; edit?: boolean }) {
  const t = useT();
  return (
    <View style={[s.row, s.footer]}>
      <Button variant="ghost" onPress={() => editor?.close()}>
        {t('calendar.ui.cancel', 'Cancel')}
      </Button>
      <Button variant="primary" disabled={editor?.busy} onPress={() => editor?.save()}>
        {edit ? t('calendar.ui.saveChanges', 'Save changes') : t('calendar.ui.scheduleEvent', 'Schedule event')}
      </Button>
    </View>
  );
}
