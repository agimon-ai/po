import {
  AgentAvatar,
  AudioLinesIcon,
  Button,
  HelpIcon,
  ListIcon,
  Sheet,
  Switch,
  TargetIcon,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import { StoryFrame, seedStorySession, storyTheme } from '../../components/Story.fixture.tsx';
import type { DialogRequest } from '../../lib/sessionModel';
import { menuStore } from '../../stores/menuStore';
import { ModelChoices, SessionSettings } from './SessionSettings.tsx';
import { WakePeriodView } from './WakePeriodView';

const meta = { title: 'Web/SessionSettings', component: SessionSettings, tags: ['style-system', 'mockup'] };
export default meta;

const agent = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  thinkingLevel: 'high',
  sessionId: 'story-session',
  sessionName: 'Session Settings UX',
  messageCount: 0,
  isStreaming: false,
};

const domainsDialog: DialogRequest = {
  id: 'domains-dialog',
  method: 'select',
  title: 'Domains',
  message: '',
  options: ['[x] development', '[x] design', '[x] help', '[ ] research'],
  placeholder: '',
  prefill: '',
};

function seed(dialog: DialogRequest | null, pinnedModels: string[] = []): void {
  seedStorySession(
    {
      statuses: {
        'po-preset': '[copilot]',
        'po-profile': 'Ponytail',
        'po-domain': 'development, design, help',
        // Modes: an empty status is loaded but off, text is on and says what the mode is doing.
        'plan-mode': '',
        goal: 'Ship the settings panel',
        'po-voice': '',
      },
      agent,
      dialog,
      pinnedModels,
      stats: {
        contextPercent: 44,
        contextTokens: 88_000,
        contextWindow: 200_000,
        cost: 22.73,
        totalTokens: 1_200_000,
      },
    },
    { canInteract: true },
  );
  menuStore.setState(() => ({ pending: null, at: 0, claimed: dialog && { dialogId: dialog.id, menu: 'domains' } }));
}

function Panel({ dialog = null, wakeRow }: { dialog?: DialogRequest | null; wakeRow?: ReactNode }) {
  seed(dialog);
  return (
    <StoryFrame className="h-240 w-90 bg-po-bg">
      <SessionSettings onClose={() => undefined} wakeRow={wakeRow} />
    </StoryFrame>
  );
}

/** Everything collapsed: every current choice readable in one column. */
export const Playground = { render: () => <Panel /> };
/** The domains row open on its claimed dialog, drafting a set that lands on Apply. */
export const DomainsOpen = { render: () => <Panel dialog={domainsDialog} /> };

const storyModels = [
  { provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: true },
  { provider: 'anthropic', id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', reasoning: false },
  { provider: 'openai-codex', id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol', reasoning: true },
  { provider: 'openai-codex', id: 'gpt-5.6-mini', name: 'GPT 5.6 Mini', reasoning: true },
];
/** Host pins lead the model list, marked with a pin; a pin whose provider is gone is not offered. */
function ModelPinnedTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  seed(null, ['openai-codex/gpt-5.6-sol', 'gemini/gemini-3-pro']);
  return (
    <div style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg">
      <StoryFrame className="h-240 w-90 bg-po-bg">
        <ModelChoices agent={agent} models={storyModels} levels={['off', 'low', 'high']} fastMode={false} />
      </StoryFrame>
    </div>
  );
}
export const ModelPinned = { render: () => <ModelPinnedTarget /> };
export const ModelPinnedDark = { render: () => <ModelPinnedTarget scheme="dark" /> };
function WakePeriodTarget({ editing = false, inherited = false, failed = false }) {
  const [override, setOverride] = useState<number | undefined>(inherited ? undefined : 360);
  return (
    <Panel
      wakeRow={
        <WakePeriodView
          initialOpen={editing}
          summary={override === undefined ? '2 hours · Profile' : `${override} min · Session override`}
          help="15 minutes to 7 days. Your profile uses 2 hours."
          minutes={override ?? 120}
          override={override !== undefined}
          error={failed ? 'The period was not saved. Try again.' : undefined}
          save={async (ms) => {
            if (failed) return false;
            setOverride(ms === null ? undefined : ms / 60_000);
            return true;
          }}
        />
      }
    />
  );
}

export const WakePeriod = { render: () => <WakePeriodTarget inherited /> };
export const WakePeriodEdit = { render: () => <WakePeriodTarget editing /> };
export const WakePeriodError = { render: () => <WakePeriodTarget editing failed /> };

/** Stage A target: each session value says, quietly, where it came from; one link reaches workspace defaults. */
function ProvenanceTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  const rows = [
    { label: 'Preset', value: 'copilot', origin: 'From Studio Mac' },
    { label: 'Profile', value: 'Ponytail', origin: 'From sample-site' },
    { label: 'Voice language', value: 'English (en)', origin: 'From Global' },
    { label: 'Domains', value: 'development', origin: 'This session' },
  ];
  return (
    <div style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-po-text">
      <section
        aria-label="Session settings sources"
        className="flex w-90 flex-col gap-1 rounded-lg border border-po-border bg-po-panel p-4"
      >
        {rows.map((row) => (
          <div key={row.label} className="flex items-baseline justify-between gap-3 py-1">
            <span className="text-base text-po-text">
              {row.label} <span className="text-po-dim">·</span> {row.value}
            </span>
            <span className="shrink-0 text-sm text-po-dim">{row.origin}</span>
          </div>
        ))}
        <a href="#workspace-defaults" className="mt-2 self-end text-sm text-po-green">
          Workspace defaults →
        </a>
      </section>
    </div>
  );
}
export const Provenance = { render: () => <ProvenanceTarget /> };
export const ProvenanceDark = { render: () => <ProvenanceTarget scheme="dark" /> };

function SwitchPanel({ state, desktop = false }: { state: string; desktop?: boolean }) {
  const failed = ['held', 'partial', 'failed'].includes(state);
  const reverted = state === 'reverted';
  seedStorySession(
    {
      agent,
      entries:
        state === 'held' || state === 'partial' ? [{ kind: 'queued', id: 'message', text: 'Start the review' }] : [],
      statuses: { 'po-preset': '[copilot]', 'po-domain': 'development', 'po-profile': 'Ponytail', 'plan-mode': '' },
      ...(['remote', 'collapsed', 'confirming'].includes(state)
        ? {}
        : {
            settingsSwitch: {
              id: 'example',
              phase: failed ? 'failed' : reverted ? 'applying' : 'waiting',
              from: state === 'pair' ? { mode: [], model: ['anthropic/claude-opus-5-5'] } : { preset: ['copilot'] },
              to: state === 'pair' ? { mode: ['plan'], model: ['openai-codex/gpt-5.6-sol'] } : { preset: ['review'] },
              retryable: failed && state !== 'partial',
              ...(reverted ? { queued: { id: 'next', to: { preset: ['copilot'] } } } : {}),
              ...(failed
                ? {
                    reason:
                      state === 'partial' ? 'The domain is no longer available.' : 'The preset is no longer available.',
                    held: state !== 'failed',
                    ...(state === 'partial'
                      ? {
                          from: { preset: ['copilot'], domains: ['development'] },
                          to: { preset: ['review'], domains: ['design'] },
                          actual: { preset: ['review'], domains: ['development'] },
                        }
                      : { actual: { preset: ['copilot'] } }),
                  }
                : {}),
            },
          }),
      settingClient: {
        enabled: true,
        connected: true,
        intents: {},
        pending: state === 'confirming' ? { preset: 'Confirming…' } : {},
        errors: state === 'remote' ? { preset: 'Changed on another device' } : {},
        options: {},
        capabilities: {
          model: state === 'pair' ? 'openai-codex/gpt-5.6-sol' : 'anthropic/claude-opus-5-5',
          levels: ['high'],
          fast: false,
        },
      },
    },
    { canInteract: true },
  );
  return (
    <StoryFrame className={desktop ? 'h-240 w-120 bg-po-bg' : 'h-240 w-90 bg-po-bg'}>
      {desktop ? (
        <SessionSettings onClose={() => undefined} />
      ) : (
        <Sheet open>
          <SessionSettings inSheet onClose={() => undefined} />
        </Sheet>
      )}
    </StoryFrame>
  );
}
function ModeIconsPreview() {
  const [plan, setPlan] = useState(true);
  return (
    <StoryFrame className="w-90 bg-po-bg">
      <section className="flex flex-col gap-1 px-3 py-3 text-sm">
        <p className="px-2 text-po-dim">Modes</p>
        {(
          [
            ['Help', HelpIcon],
            ['Plan', ListIcon],
            ['Goal', TargetIcon],
            ['Voice', AudioLinesIcon],
          ] as const
        ).map(([name, Icon]) => {
          const on = name === 'Plan' && plan;
          return (
            <div key={name} className="flex items-center gap-3 px-2 py-1.5">
              <Icon aria-hidden className={on ? 'size-4 shrink-0 text-po-green' : 'size-4 shrink-0 text-po-dim'} />
              <label className="flex flex-1 flex-col" htmlFor={name}>
                {name}
                {name !== 'Plan' && <span className="text-po-dim">This session has not reported the mode.</span>}
              </label>
              <Switch id={name} disabled={name !== 'Plan'} checked={on} onCheckedChange={setPlan} />
            </div>
          );
        })}
      </section>
    </StoryFrame>
  );
}
export const ModeIcons = { render: () => <ModeIconsPreview /> };
export const PendingPhone = { render: () => <SwitchPanel state="pair" /> };
export const PendingDesktop = { render: () => <SwitchPanel state="pair" desktop /> };
export const PickedDuringTurn = { render: () => <SwitchPanel state="waiting" /> };
export const PickedThenRevertedWhileApplying = { render: () => <SwitchPanel state="reverted" /> };
export const PickedThenRevertedBeforeApplying = { render: () => <SwitchPanel state="collapsed" /> };
export const SwitchFailedHeld = { render: () => <SwitchPanel state="held" /> };
export const SwitchFailedNoHeld = { render: () => <SwitchPanel state="failed" /> };
export const PartialNotRetryable = { render: () => <SwitchPanel state="partial" /> };
export const ChangedOnAnotherDevice = { render: () => <SwitchPanel state="remote" /> };
export const Confirming = { render: () => <SwitchPanel state="confirming" /> };
export const DesktopPanel = { render: () => <SwitchPanel state="waiting" desktop /> };

/** Focused target for an owner reviewing a profile while two edits wait. */
function SettingsReview({ desktop = false }: { desktop?: boolean }) {
  const [plan, setPlan] = useState(true);
  const [model, setModel] = useState(true);
  const [open, setOpen] = useState(false);
  const [assistant, setAssistant] = useState('Ponytail');
  const pending = [plan && 'Plan', model && 'Model'].filter(Boolean).join(' and ');
  return (
    <StoryFrame className={desktop ? 'w-120 bg-po-bg' : 'w-full bg-po-bg'}>
      <section className="divide-y divide-po-border text-sm">
        <header className="px-5 py-3">
          <h2 className="text-base font-semibold">Session settings</h2>
          <p className="text-po-dim">For Review component stories · Only this session</p>
        </header>
        <div className="space-y-3 px-5 py-4">
          <p role="status" className="text-po-dim">
            {pending && pending + ' will update after this step.'}
          </p>
          <p className="text-po-dim">Modes</p>
          <div className="flex items-center justify-between">
            <label htmlFor="review-plan">Plan</label>
            <Switch id="review-plan" checked={plan} onCheckedChange={setPlan} />
          </div>
        </div>
        <div className="space-y-3 px-5 py-4">
          <Button
            variant="ghost"
            type="button"
            className="w-full justify-start gap-2 px-0"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <span className="w-24 text-left text-po-dim">Agent</span>
            <AgentAvatar name={assistant} size="sm" />
            {assistant}
          </Button>
          {open &&
            ['Ponytail', 'Tuck (Dev)'].map((name) => (
              <Button
                key={name}
                type="button"
                variant="ghost"
                className="w-full justify-start gap-2"
                aria-pressed={assistant === name}
                onClick={() => {
                  setAssistant(name);
                  setOpen(false);
                }}
              >
                <AgentAvatar name={name} size="sm" />
                {name}
              </Button>
            ))}
        </div>
        <Button
          variant="ghost"
          type="button"
          className="w-full justify-start gap-2 px-5 py-4"
          onClick={() => setModel(!model)}
        >
          <span className="w-24 text-left text-po-dim">Model</span>
          {model ? 'gpt-5.6-sol' : 'claude-opus-5-5'}
        </Button>
      </section>
    </StoryFrame>
  );
}

export const ReviewPhone = { render: () => <SettingsReview /> };
export const ReviewDesktop = { render: () => <SettingsReview desktop /> };
