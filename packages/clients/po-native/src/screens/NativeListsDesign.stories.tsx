/* Approved hybrid large-content targets. Runtime Views, deterministic local actions only.
 * Browser stories are not native runtime or performance evidence. */
import type { WebTemplateRailWorkspace } from '@agimon-ai/po-core/native';
import { Button, ChevronRightIcon, fontOf, Input, Sheet, SheetContent, Spinner } from '@agimon-ai/po-native-components';
import { CompletionRows, SessionScreen, SwitchNotice } from '@agimon-ai/po-native-dashboard';
import { SessionsScreen as AdvancedSessions } from '@agimon-ai/po-native-dashboard';
import {
  commandCompletions,
  type CompletionKind,
  type ContextGroup,
  fileCompletions,
  type ModelChoice,
  totalTokens,
} from '@agimon-ai/po-web-dashboard/core';
import { defaultRailWorkspaces, railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import type { PiSessionHistoryItem } from '@agimon-ai/po-web-dashboard/types';
import { type ReactNode, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

// Story-only source imports. Runtime code never imports this file.
import { ImageViewerView } from '../../../../../layers/web/po-image-gen/src/extensions/workspaces/sessions/(frontend)/tool/_components/SessionImagesView.native';
import { SESSION_IMAGES } from '../../../../../layers/web/po-image-gen/src/extensions/workspaces/sessions/(frontend)/tool/_components/storyImages';
import { ContextFaceView } from '../components/ContextFace';
import { ResumeSheetView } from '../components/ResumeSheetView';
import {
  type SessionChoice,
  SessionChoicesView,
  sessionChoicesStyles,
  SessionOptionRow,
} from '../components/SessionChoicesView';
import { WakePeriodView } from '../components/WakePeriodView';
import { type DesignScheme, PhoneFrame } from './designFrame';

const noop = () => undefined;
type LoadState = 'ready' | 'loading' | 'empty' | 'error';
const ACTIONS = templateRailStub().rail.actions;
const LONG_NAME = 'Review pairing, workspace trust and reconnection across every supported device';
const WORKSPACES = defaultRailWorkspaces();
const MANY_WORKSPACES: WebTemplateRailWorkspace[] = Array.from({ length: 8 }, (_, group) => ({
  ...WORKSPACES[group % WORKSPACES.length]!,
  id: `workspace-${group}`,
  name: group === 0 ? 'po' : `Workspace ${group + 1}`,
  sessions: Array.from({ length: 24 }, (_, index) =>
    railSession({
      ...WORKSPACES[0]!.sessions[index % WORKSPACES[0]!.sessions.length]!,
      id: `session-${group}-${index}`,
      ordinal: index + 1,
      name: index === 0 ? 'Review pairing flow' : `Review change ${index + 1}`,
      active: group === 0 && index === 0,
    }),
  ),
}));
const MODELS: readonly ModelChoice[] = [
  { provider: 'openai', id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', reasoning: true },
  { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus', reasoning: true },
  ...Array.from({ length: 78 }, (_, index) => ({
    provider: 'example-provider',
    id: `example-model-${String(index + 1).padStart(2, '0')}`,
    name: `Example model ${index + 1}`,
    reasoning: true,
  })),
];
const THREADS: readonly PiSessionHistoryItem[] = Array.from({ length: 80 }, (_, index) => ({
  id: `history-${index}`,
  name: ['Review pairing flow', 'Prepare release notes', 'Triage test failures'][index % 3],
  firstMessage: 'Continue the work from the last saved conversation.',
  createdAt: '2026-10-19T10:30:00.000Z',
  updatedAt: new Date(Date.UTC(2026, 9, 20, 10, 30) - index * 3600000).toISOString(),
}));
const FILES = Array.from({ length: 120 }, (_, index) => `src/components/Review${index + 1}.tsx`);
const COMMANDS = [
  { name: 'compact', description: 'Free up context by summarising this conversation' },
  { name: 'model', description: 'Choose a model for this session' },
  { name: 'skill:po-development', description: 'Implement scoped code changes and verify them' },
  { name: 'skill:design-workflow', description: 'Design and review source-backed UI targets' },
];
const GROUPS: readonly ContextGroup[] = [
  {
    id: 'copilot',
    label: 'copilot',
    kind: 'preset',
    detail: '',
    tokens: 1840,
    inactiveTokens: 313,
    items: [
      { owner: 'po-read', itemKind: 'tool', name: 'read', tokens: 161, active: true, source: 'extension' },
      { owner: 'po-grep', itemKind: 'tool', name: 'grep', tokens: 179, active: true, source: 'extension' },
      { owner: 'po-runner', itemKind: 'tool', name: 'bash', tokens: 266, active: true, source: 'extension' },
      { owner: 'po-edit', itemKind: 'tool', name: 'edit', tokens: 313, active: false, source: 'extension' },
      { owner: 'po-skill', itemKind: 'tool', name: 'load_skill', tokens: 1234, active: true, source: 'extension' },
    ],
  },
];

/** The actual session composition beneath a real shared sheet, without a live runtime. */
function SheetStage({
  scheme = 'dark',
  children,
  list = false,
}: {
  scheme?: DesignScheme;
  list?: boolean;
  children: ReactNode | ((pick: (text: string) => void) => ReactNode);
}) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState('');
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <SessionScreen
          sessionId="native-lists-target"
          entries={[
            { id: 'question', role: 'user', text: 'Review the pairing flow.' },
            { id: 'reply', role: 'assistant', text: 'Po finished the review. The notes are ready whenever you are.' },
          ]}
          draft={draft}
          onDraftChange={setDraft}
          onSend={() => false}
          composer={{ preset: 'copilot' }}
        />
        <Sheet open={open} onOpenChange={setOpen}>
          {list && typeof children !== 'function' ? (
            children
          ) : (
            <SheetContent>
              {typeof children === 'function'
                ? children((text) => {
                    setDraft(text);
                    setOpen(false);
                  })
                : children}
            </SheetContent>
          )}
        </Sheet>
      </View>
    </PhoneFrame>
  );
}

function SessionsTarget({
  scheme = 'dark',
  state = 'ready',
  long = false,
}: {
  scheme?: DesignScheme;
  state?: LoadState;
  long?: boolean;
}) {
  const [headerAction, setHeaderAction] = useState<ReactNode>(null);
  const workspaces =
    state === 'empty'
      ? []
      : long
        ? MANY_WORKSPACES.map((workspace) => ({
            ...workspace,
            name: `${workspace.name}: ${LONG_NAME}`,
            sessions: workspace.sessions.map((session) => ({ ...session, name: LONG_NAME })),
          }))
        : state === 'error'
          ? [{ ...WORKSPACES[0]!, available: false }]
          : MANY_WORKSPACES;
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.rail}>
        <View style={styles.sessionsHeader}>
          <Text accessibilityRole="header" style={styles.screenTitle}>
            Sessions
          </Text>
          {headerAction}
        </View>
        {state === 'loading' ? (
          <View style={styles.body}>
            <Spinner label="Loading sessions" />
          </View>
        ) : (
          <AdvancedSessions
            workspaces={workspaces}
            actions={ACTIONS}
            openSession={noop}
            setHeaderAction={setHeaderAction}
          />
        )}
      </View>
    </PhoneFrame>
  );
}

function ImageViewerTarget({ scheme = 'dark' }: { scheme?: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <ImageViewerView image={SESSION_IMAGES[0]!} />
      </View>
    </PhoneFrame>
  );
}

const AXES = {
  Preset: ['Copilot', 'Minimal'],
  Profile: ['ponytail', 'support'],
  Domains: ['development', 'testing', 'design'],
  Modes: ['Voice', 'Telemetry'],
  Thinking: ['off', 'low', 'medium', 'high'],
} as const;
type OptionsPage = 'Session options' | 'Model' | keyof typeof AXES;
function ModelTarget({
  scheme = 'dark',
  state = 'ready',
  menu = false,
  long = false,
}: {
  scheme?: DesignScheme;
  state?: LoadState;
  menu?: boolean;
  long?: boolean;
}) {
  const models = long
    ? MODELS.map((model) => ({ ...model, id: `${model.id}-extended-context-review-with-a-long-identifier` }))
    : MODELS;
  const [page, setPage] = useState<OptionsPage>(menu ? 'Session options' : 'Model');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(`${models[0]!.provider}/${models[0]!.id}`);
  const [values, setValues] = useState<Record<keyof typeof AXES, readonly string[]>>({
    Preset: ['Copilot'],
    Profile: ['ponytail'],
    Domains: ['development', 'testing'],
    Modes: ['Voice'],
    Thinking: ['medium'],
  });
  const [domains, setDomains] = useState<readonly string[]>(values.Domains);
  const matches = models.filter((model) =>
    `${model.id} ${model.provider}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const chosen = models.find((model) => `${model.provider}/${model.id}` === selected)!;
  const back = () => {
    setQuery('');
    setPage('Session options');
  };
  const optionRows = [
    { label: 'Preset', value: values.Preset.join(', ') },
    { label: 'Profile', value: values.Profile.join(', ') },
    { label: 'Domains', value: values.Domains.join(', ') },
    { label: 'Modes', value: `${values['Modes'].length} on` },
    { label: 'Model', value: chosen.id, mono: true },
    { label: 'Thinking', value: values.Thinking.join(', ') },
    { label: 'Context', value: '61%', readOnly: true },
    { label: 'Cost', value: '$62.21', readOnly: true },
  ];
  const choices =
    page === 'Model'
      ? matches.map((model) => ({
          key: `${model.provider}/${model.id}`,
          label: model.id,
          hint: model.provider,
          on: selected === `${model.provider}/${model.id}`,
          mono: true,
        }))
      : page === 'Session options'
        ? []
        : AXES[page].map((value) => ({
            key: value,
            label: value,
            on: (page === 'Domains' ? domains : values[page]).includes(value),
          }));
  return (
    <SheetStage scheme={scheme} list>
      <SessionChoicesView
        title={page}
        onBack={page === 'Session options' ? undefined : back}
        choices={state === 'loading' && page === 'Model' ? [] : choices}
        header={
          page === 'Session options' ? (
            <View style={styles.list}>
              {optionRows.map((row, index) => (
                <SessionOptionRow
                  key={row.label}
                  first={index === 0}
                  label={row.label}
                  value={row.value}
                  mono={row.mono}
                  onPress={
                    row.readOnly
                      ? undefined
                      : () => {
                          if (row.label === 'Domains') setDomains(values.Domains);
                          setPage(row.label as OptionsPage);
                        }
                  }
                />
              ))}
            </View>
          ) : page === 'Model' ? (
            <Input
              value={query}
              onChangeText={setQuery}
              placeholder="Search models"
              accessibilityLabel="Search models"
              autoCapitalize="none"
            />
          ) : undefined
        }
        empty={
          page === 'Model' ? (
            state === 'loading' ? (
              <Spinner label="Asking the session for its models" />
            ) : (
              <Text style={[styles.meta, styles.empty]}>No models match. Try a model or provider name.</Text>
            )
          ) : undefined
        }
        onPick={(value) => {
          if (page === 'Model') {
            setSelected(value);
            back();
          } else if (page !== 'Session options') {
            const multi = page === 'Domains' || page === 'Modes';
            const current = page === 'Domains' ? domains : values[page];
            const next = multi
              ? current.includes(value)
                ? current.filter((item) => item !== value)
                : [...current, value]
              : [value];
            if (page === 'Domains') setDomains(next);
            else {
              setValues({ ...values, [page]: next });
              if (page !== 'Modes') back();
            }
          }
        }}
        footer={
          page === 'Domains' ? (
            <Button
              variant="primary"
              onPress={() => {
                setValues({ ...values, Domains: domains });
                back();
              }}
            >
              Apply {domains.length} domains
            </Button>
          ) : undefined
        }
      />
    </SheetStage>
  );
}

type ProfileState = 'ready' | 'loading' | 'partial' | 'error' | 'applying' | 'busy' | 'retrying';

/** Fixed API-shaped states, with local choices only. No session, transport or timers. */
function ProfileTarget({ scheme = 'dark', state = 'ready' }: { scheme?: DesignScheme; state?: ProfileState }) {
  const [current, setCurrent] = useState('writer');
  const [shown, setShown] = useState(state);
  const applying = shown === 'applying' || shown === 'busy';
  const choices: SessionChoice[] =
    shown === 'loading'
      ? []
      : [
          { key: '', label: 'None', on: current === '', disabled: applying },
          ...(shown === 'error'
            ? []
            : [
                {
                  key: 'writer',
                  label: 'Mara',
                  hint: 'Writing and thoughtful replies',
                  on: current === 'writer',
                  disabled: applying,
                },
                ...(shown === 'partial' || shown === 'retrying'
                  ? []
                  : [
                      { key: 'support', label: 'Reed', hint: 'Support', on: current === 'support', disabled: applying },
                    ]),
              ]),
        ];
  return (
    <SheetStage scheme={scheme} list>
      <SessionChoicesView
        title="Profile"
        onBack={noop}
        choices={choices}
        onPick={applying ? undefined : setCurrent}
        header={
          shown === 'loading' ? (
            <View style={sessionChoicesStyles.waiting}>
              <Spinner size="small" color="dim" label="Loading profiles" />
            </View>
          ) : undefined
        }
        footer={
          shown === 'ready' || shown === 'loading' ? undefined : (
            <View>
              {applying || shown === 'retrying' ? (
                <>
                  <Spinner
                    size="small"
                    color="dim"
                    label={shown === 'retrying' ? 'Loading profiles' : 'Applying profile'}
                  />
                  {applying ? (
                    <Text style={sessionChoicesStyles.meta}>
                      {shown === 'busy' ? 'Applies after the current step' : 'Applying profile'}
                    </Text>
                  ) : null}
                </>
              ) : (
                <>
                  <Text style={sessionChoicesStyles.meta}>
                    {shown === 'error' ? 'Could not reach the session. Try again.' : 'Some profiles are unavailable.'}
                  </Text>
                  <Button variant="secondary" onPress={() => setShown('ready')}>
                    Retry
                  </Button>
                </>
              )}
            </View>
          )
        }
      />
    </SheetStage>
  );
}

function ResumeTarget({
  scheme = 'dark',
  state = 'ready',
  long = false,
}: {
  scheme?: DesignScheme;
  state?: LoadState;
  long?: boolean;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return (
    <SheetStage scheme={scheme} list>
      <ResumeSheetView
        threads={
          state === 'loading' || state === 'error'
            ? null
            : state === 'empty'
              ? []
              : THREADS.map((thread) => ({ ...thread, name: long ? LONG_NAME : thread.name }))
        }
        error={
          state === 'error' ? 'Saved conversations could not be read. Your existing conversations are unchanged.' : ''
        }
        busy={busy}
        onResume={setBusy}
        formatDate={(iso) => date.format(new Date(iso))}
      />
    </SheetStage>
  );
}

function ContextTarget({
  scheme = 'dark',
  empty = false,
  long = false,
}: {
  scheme?: DesignScheme;
  empty?: boolean;
  long?: boolean;
}) {
  const [face, setFace] = useState('Context');
  const groups = empty
    ? []
    : long
      ? GROUPS.map((group) => ({
          ...group,
          label: LONG_NAME,
          items: group.items.map((item) => ({ ...item, name: `${item.name}: ${LONG_NAME}` })),
        }))
      : GROUPS;
  const tabs = (
    <View style={styles.activityTabs} accessibilityRole="tablist">
      {['Activity', 'Context'].map((label) => (
        <Pressable
          key={label}
          accessibilityRole="tab"
          accessibilityState={{ selected: face === label }}
          onPress={() => setFace(label)}
          style={styles.activityTab(face === label)}
        >
          <Text style={styles.label}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
  return (
    <SheetStage scheme={scheme} list>
      {face === 'Context' ? (
        <ContextFaceView
          sheet
          header={tabs}
          groups={groups}
          total={empty ? null : totalTokens(groups)}
          idle={empty ? 0 : 313}
          systemPrompt={{ tokens: 2943, stage: 'base' }}
        />
      ) : (
        <SheetContent>
          {tabs}
          <View style={styles.body}>
            <Text style={styles.label}>Nothing supervised yet</Text>
            <Text style={styles.meta}>{"A package's group appears here once its extension reports in."}</Text>
          </View>
        </SheetContent>
      )}
    </SheetStage>
  );
}

/** Actual pure CompletionRows inside the actual Sheet, no simulated file-search transport. */
function InsertTarget({
  scheme = 'dark',
  state = 'ready',
  long = false,
}: {
  scheme?: DesignScheme;
  state?: LoadState;
  long?: boolean;
}) {
  const [kind, setKind] = useState<CompletionKind | null>('file');
  const [query, setQuery] = useState('');
  const files = long
    ? FILES.map((file) => `${file.slice(0, -4)}/pairing-and-reconnection-review-for-every-supported-device.tsx`)
    : FILES;
  const items =
    kind === 'file'
      ? fileCompletions(files.filter((file) => file.toLowerCase().includes(query.trim().toLowerCase())))
      : commandCompletions(COMMANDS, kind ?? 'command', query);
  const title =
    kind === 'file' ? 'Files' : kind === 'skill' ? 'Skills' : kind === 'command' ? 'Slash commands' : 'Insert';
  return (
    <SheetStage scheme={scheme}>
      {(pick) => (
        <>
          <View style={styles.choiceHeader}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to insert"
              disabled={kind === null}
              onPress={() => {
                setKind(null);
                setQuery('');
              }}
              style={[styles.back, kind === null && styles.hidden]}
            >
              <View style={styles.flip}>
                <ChevronRightIcon size={18} color="hi" />
              </View>
            </Pressable>
            <Text style={styles.choiceTitle} accessibilityRole="header">
              {title}
            </Text>
            <View style={styles.back} />
          </View>
          <View style={styles.body}>
            {kind === null ? (
              <View style={styles.list}>
                {(
                  [
                    { kind: 'file', title: 'Files', hint: 'Point Po at a file in this folder' },
                    { kind: 'skill', title: 'Skills', hint: 'Use one of your skills' },
                    { kind: 'command', title: 'Slash commands', hint: 'Run a session command' },
                  ] as const
                ).map((entry, index) => (
                  <Pressable
                    key={entry.kind}
                    accessibilityRole="button"
                    onPress={() => setKind(entry.kind)}
                    style={[styles.item, index > 0 && styles.divider]}
                  >
                    <View style={styles.flex}>
                      <Text style={styles.label}>{entry.title}</Text>
                      <Text style={styles.meta}>{entry.hint}</Text>
                    </View>
                    <ChevronRightIcon size={16} color="faint" />
                  </Pressable>
                ))}
              </View>
            ) : (
              <>
                <Input
                  value={query}
                  onChangeText={setQuery}
                  placeholder={`Search ${title.toLowerCase()}`}
                  accessibilityLabel={`Search ${title.toLowerCase()}`}
                  autoCapitalize="none"
                />
                {state === 'loading' ? (
                  <Spinner label="Searching" />
                ) : state === 'error' ? (
                  <Text accessibilityRole="alert" style={styles.error}>
                    Files could not be read. Your draft is unchanged.
                  </Text>
                ) : state === 'empty' || items.length === 0 ? (
                  <Text style={styles.meta}>No {title.toLowerCase()} match.</Text>
                ) : (
                  <CompletionRows items={items} onPick={(item) => pick(item.insert)} />
                )}
              </>
            )}
          </View>
        </>
      )}
    </SheetStage>
  );
}

export const meta = { title: 'Native/Design/Familiar lists', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <SessionsTarget /> };
export const Light = { render: () => <SessionsTarget scheme="light" /> };
export const SessionsLongLabels = { render: () => <SessionsTarget long /> };
export const SessionsLoading = { render: () => <SessionsTarget state="loading" /> };
export const SessionsEmpty = { render: () => <SessionsTarget state="empty" /> };
export const SessionsUnavailable = { render: () => <SessionsTarget state="error" /> };
export const ImageViewer = { render: () => <ImageViewerTarget /> };
export const ImageViewerLight = { render: () => <ImageViewerTarget scheme="light" /> };
export const Model = { render: () => <ModelTarget /> };
export const ModelLight = { render: () => <ModelTarget scheme="light" /> };
export const ModelLoading = { render: () => <ModelTarget state="loading" /> };
export const ModelLongLabels = { render: () => <ModelTarget long /> };
export const Options = { render: () => <ModelTarget menu /> };
export const OptionsLight = { render: () => <ModelTarget scheme="light" menu /> };
export const ProfileReady = { render: () => <ProfileTarget /> };

function WakePeriodTarget({
  scheme = 'dark',
  editing = false,
  failed = false,
}: {
  scheme?: DesignScheme;
  editing?: boolean;
  failed?: boolean;
}) {
  const [open, setOpen] = useState(editing);
  const [override, setOverride] = useState<number | undefined>(editing ? 360 : undefined);
  return (
    <SheetStage scheme={scheme} list>
      {open ? (
        <WakePeriodView
          summary={override === undefined ? '2 hours · Profile' : `${override / 60} hours · Session override`}
          help="15 minutes to 7 days. Your profile uses 2 hours."
          minutes={override ?? 120}
          override={override !== undefined}
          error={failed ? 'The period was not saved. Try again.' : undefined}
          save={async (ms) => {
            if (failed) return false;
            setOverride(ms === null ? undefined : ms / 60_000);
            return true;
          }}
          onBack={() => setOpen(false)}
        />
      ) : (
        <SessionChoicesView
          title="Session options"
          header={
            <View style={sessionChoicesStyles.list}>
              <SessionOptionRow first label="Preset" value="Copilot" />
              <SessionOptionRow label="Profile" value="Account manager" />
              <SessionOptionRow
                label="Wake period"
                value={override === undefined ? '2 hours · Profile' : `${override} min · Override`}
                onPress={() => setOpen(true)}
              />
            </View>
          }
        />
      )}
    </SheetStage>
  );
}

export const WakePeriod = { render: () => <WakePeriodTarget /> };
export const WakePeriodEdit = { render: () => <WakePeriodTarget editing /> };
export const WakePeriodEditLight = { render: () => <WakePeriodTarget editing scheme="light" /> };
export const WakePeriodError = { render: () => <WakePeriodTarget editing failed /> };
export const ProfileLight = { render: () => <ProfileTarget scheme="light" /> };
export const ProfileLoading = { render: () => <ProfileTarget state="loading" /> };
export const ProfilePartial = { render: () => <ProfileTarget state="partial" /> };
export const ProfileError = { render: () => <ProfileTarget state="error" /> };
export const ProfileApplying = { render: () => <ProfileTarget state="applying" /> };
export const ProfileApplyingBusy = { render: () => <ProfileTarget state="busy" /> };
export const ProfileRetrying = { render: () => <ProfileTarget state="retrying" /> };
export const Resume = { render: () => <ResumeTarget /> };
export const ResumeLight = { render: () => <ResumeTarget scheme="light" /> };
export const ResumeLoading = { render: () => <ResumeTarget state="loading" /> };
export const ResumeEmpty = { render: () => <ResumeTarget state="empty" /> };
export const ResumeError = { render: () => <ResumeTarget state="error" /> };
export const ResumeLongLabels = { render: () => <ResumeTarget long /> };
export const Context = { render: () => <ContextTarget /> };
export const ContextLight = { render: () => <ContextTarget scheme="light" /> };
export const ContextEmpty = { render: () => <ContextTarget empty /> };
export const ContextLongLabels = { render: () => <ContextTarget long /> };
export const Insert = { render: () => <InsertTarget /> };
export const InsertLight = { render: () => <InsertTarget scheme="light" /> };
export const InsertLoading = { render: () => <InsertTarget state="loading" /> };
export const InsertEmpty = { render: () => <InsertTarget state="empty" /> };
export const InsertError = { render: () => <InsertTarget state="error" /> };
export const InsertLongLabels = { render: () => <InsertTarget long /> };

const styles = StyleSheet.create((theme) => {
  const text = (size: 'sm' | 'base' | 'lg' | '3xl', color: string) => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    rail: { flex: 1, backgroundColor: theme.colors.rail, paddingTop: theme.spacing(6) },
    sessionsHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(5),
      paddingBottom: theme.spacing(2),
    },
    screenTitle: { ...text('3xl', theme.colors.hi), flex: 1, fontWeight: theme.fontWeight.semibold },
    body: { padding: theme.spacing(4), gap: theme.spacing(3) },
    flex: { flex: 1, minWidth: 0 },
    label: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    flexLabel: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium, flex: 1 },
    meta: text('sm', theme.colors.dim),
    error: text('sm', theme.colors.red),
    value: { ...text('base', theme.colors.dim), maxWidth: 170 },
    mono: { fontFamily: fontOf(theme.fontFamily.mono) },
    empty: { padding: theme.spacing(4) },
    list: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      overflow: 'hidden',
    },
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      minHeight: 52,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
    },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
    pressed: { backgroundColor: theme.colors['tint-green'] },
    choiceHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(3),
      paddingBottom: theme.spacing(2),
    },
    back: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    hidden: { opacity: 0 },
    flip: { transform: [{ rotate: '180deg' }] },
    choiceTitle: {
      ...text('lg', theme.colors.hi),
      fontWeight: theme.fontWeight.semibold,
      flex: 1,
      textAlign: 'center',
    },
    activityTabs: {
      flexDirection: 'row',
      gap: theme.spacing(6),
      paddingHorizontal: theme.spacing(5),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    activityTab: (active: boolean) => ({
      minHeight: 44,
      justifyContent: 'center',
      paddingTop: theme.spacing(2),
      paddingBottom: theme.spacing(3),
      borderBottomWidth: 2,
      borderBottomColor: active ? theme.colors.green : 'transparent',
    }),
  };
});

function SwitchPage({
  state,
  scheme = 'dark',
}: {
  scheme?: DesignScheme;
  state: 'picked' | 'model' | 'offline' | 'confirming' | 'error' | 'held';
}) {
  const [picked, setPicked] = useState(state === 'picked' ? 'Review' : state === 'model' ? 'claude-sonnet' : 'Chat');
  const menu = state === 'offline' || state === 'confirming';
  const model = state === 'model';
  const choices = model ? ['claude-sonnet', 'gpt-5'] : ['Chat', 'Review', 'Plan'];
  return (
    <SheetStage scheme={scheme} list>
      <SessionChoicesView
        title={menu ? 'Session options' : model ? 'Model' : 'Preset'}
        onBack={menu ? undefined : noop}
        offline={state === 'offline'}
        status={
          state === 'picked' ? 'Applies after the current step' : state === 'confirming' ? 'Confirming…' : undefined
        }
        notice={
          state === 'error' || state === 'held' ? (
            <SwitchNotice
              change={{
                id: 'held',
                phase: 'failed',
                from: { preset: ['Chat'] },
                to: { preset: ['Review'] },
                actual: { preset: ['Chat'] },
                reason: 'Review is unavailable.',
                held: state === 'held',
                retryable: true,
              }}
              heldCount={state === 'held' ? 2 : 0}
              onRetry={noop}
              onDismiss={async () => true}
            />
          ) : undefined
        }
        header={
          menu ? (
            <View style={sessionChoicesStyles.list}>
              {['Preset', 'Profile', 'Domains', 'Modes', 'Model', 'Thinking', 'Fast'].map((label, i) => (
                <SessionOptionRow
                  key={label}
                  first={!i}
                  label={label}
                  value={['Review', 'Support', 'Design', '1 on', 'gpt-5', 'medium', 'On'][i]!}
                  onPress={state === 'offline' ? undefined : noop}
                />
              ))}
            </View>
          ) : model ? (
            <>
              <Input value="" placeholder="Search models" accessibilityLabel="Search models" />
              <SessionOptionRow
                label="Fast"
                value={picked === 'claude-sonnet' ? 'Works only with Codex models' : 'Off'}
              />
            </>
          ) : undefined
        }
        choices={menu ? [] : choices.map((label) => ({ key: label, label, on: label === picked, mono: model }))}
        onPick={setPicked}
      />
    </SheetStage>
  );
}
export const PresetPickedDuringTurn = { render: () => <SwitchPage state="picked" /> };
export const ModelFastCodexOnly = { render: () => <SwitchPage state="model" /> };
export const PickerPageFailed = { render: () => <SwitchPage state="error" /> };
export const OptionsOffline = { render: () => <SwitchPage state="offline" /> };
export const OptionsConfirming = { render: () => <SwitchPage state="confirming" /> };
export const SwitchFailedHeld = { render: () => <SwitchPage state="held" /> };
export const SwitchFailedHeldLight = { render: () => <SwitchPage state="held" scheme="light" /> };
