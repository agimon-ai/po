import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { ActivityIcon, Button, GearIcon, PlusIcon, SendIcon, Sheet, SheetContent } from '@agimon-ai/po-web-components';
import { menuStore, sessionsStore } from '@agimon-ai/po-web-dashboard';
import { STORY_SESSION_ID, seedStorySession, StoryFrame, storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { SessionSettings } from '@agimon-ai/po-web-dashboard/views';
import { ComposerSettingsButton as SessionSettingsButton } from '@agimon-ai/po-web-dashboard/views';
import { useEffect, useState } from 'react';

/*
 * Session settings in a centered bottom sheet over the conversation and open Activity dock: the
 * real Sheet, SessionSettings and composer trigger, over a static stand-in for the frame around them.
 */

const SESSION_NAME = 'Session Settings UX';
const noop = (): void => undefined;

const profileDialog = {
  id: 'profile-dialog',
  method: 'select' as const,
  title: 'Agent',
  message: '',
  options: ['Ponytail', 'Caveman', 'Po'],
  descriptions: ['Lazy senior developer', 'Short words, straight answers', 'The default agent'],
  placeholder: '',
  prefill: '',
};

/** The open row: Model is local to the view, an axis row is open while its claimed question is out. */
type OpenRow = 'model' | 'profile' | null;

function catalogMode(id: string, label: string, order: number, detail?: string) {
  const on = detail !== undefined;
  const action = { id: on ? 'deactivate' : 'activate', label, description: '', enabled: true, needsInput: false };
  return {
    id,
    label,
    description: '',
    order,
    activation: on ? ('active' as const) : ('inactive' as const),
    condition: 'ready' as const,
    ...(detail ? { detail } : {}),
    actions: [action],
  };
}

function seed(open: OpenRow): void {
  const dialog = open === 'profile' ? profileDialog : null;
  seedStorySession(
    {
      statuses: {
        'po-preset': '[copilot]',
        'po-profile': 'Ponytail',
        'po-domain': 'development, design, help',
        'po-team-cost': '1.20',
      },
      models: [
        { provider: 'anthropic', id: 'claude-opus-5-5', name: 'claude-opus-5-5', reasoning: true },
        { provider: 'anthropic', id: 'claude-sonnet-5', name: 'claude-sonnet-5', reasoning: true },
      ],
      thinkingLevels: ['off', 'low', 'medium', 'high'],
      modes: {
        version: 1,
        revision: 1,
        modes: [
          catalogMode('plan', 'Plan', 0, 'Read-only planning mode'),
          catalogMode('help', 'Help', 1, '46 Help skills, 2 diagnostic tools'),
          catalogMode('voice-auto', 'Voice', 2),
          catalogMode('computer-use', 'Computer use', 3),
        ],
      },
      agent: {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        thinkingLevel: 'high',
        sessionId: 'story-session',
        sessionName: SESSION_NAME,
        messageCount: 0,
        isStreaming: false,
      },
      dialog,
      stats: { contextPercent: 44, contextTokens: 88_000, contextWindow: 200_000, cost: 21.53, totalTokens: 1_200_000 },
    },
    { canInteract: true },
  );
  menuStore.setState(() => ({ pending: null, at: 0, claimed: dialog && { dialogId: dialog.id, menu: 'profile' } }));
  sessionsStore.setState((state) => {
    const meta = state.byId[STORY_SESSION_ID]!;
    return { ...state, byId: { [STORY_SESSION_ID]: { ...meta, summary: { ...meta.summary, name: SESSION_NAME } } } };
  });
}

function themeStyle(scheme: 'light' | 'dark') {
  return {
    ...storyTheme(scheme),
    ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
  };
}

type TargetProps = { scheme?: 'light' | 'dark'; open?: OpenRow; phone?: boolean };

// StoryFrame keeps its first children, so the stateful scene renders as its own component inside it.
function SessionSettingsTarget(props: TargetProps) {
  return (
    <StoryFrame className="h-screen w-screen">
      <SessionSettingsScene {...props} />
    </StoryFrame>
  );
}

function SessionSettingsScene({ scheme = 'dark', open = 'model', phone = false }: TargetProps) {
  const [seeded] = useState(() => (seed(open), true));
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  // The Model row opens from a click alone, so the story clicks it once the sheet is on screen.
  useEffect(() => {
    if (open !== 'model' || container === null) return;
    const timer = setTimeout(() => {
      const triggers = container.querySelectorAll<HTMLButtonElement>('[data-testid="session-settings"] button');
      [...triggers].find((button) => button.textContent?.includes('Model'))?.click();
    }, 50);
    return () => clearTimeout(timer);
  }, [open, container]);
  return (
    <div
      ref={setContainer}
      data-seeded={seeded}
      style={themeStyle(scheme)}
      className="relative flex h-screen w-screen overflow-hidden bg-po-bg font-sans text-po-text"
    >
      {!phone ? (
        <aside className="flex w-72 shrink-0 flex-col border-r border-po-border-soft bg-po-rail">
          <div className="flex h-14 items-center justify-between border-b border-po-border-soft px-4">
            <span className="text-sm font-semibold text-po-hi">Sessions</span>
            <Button variant="ghost" size="icon" aria-label="New session" className="text-po-dim">
              <PlusIcon className="size-4" />
            </Button>
          </div>
          <div className="flex flex-1 flex-col gap-1 p-2">
            <div className="rounded-lg bg-po-tint-green px-3 py-2 text-sm font-medium text-po-hi">{SESSION_NAME}</div>
            <div className="rounded-lg px-3 py-2 text-sm text-po-dim">Release verification</div>
            <div className="rounded-lg px-3 py-2 text-sm text-po-dim">Mobile sheet audit</div>
          </div>
          <div className="border-t border-po-border-soft p-2">
            <Button variant="ghost" className="w-full justify-start gap-2 text-po-dim">
              <GearIcon className="size-4" />
              <span>Settings</span>
            </Button>
          </div>
        </aside>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-po-border-soft px-5">
          <div className="flex items-center gap-2">
            <span className="text-base font-semibold text-po-hi">{SESSION_NAME}</span>
            <span className="rounded-full bg-po-tint-green px-2 py-0.5 text-xs text-po-green">Plan · Help</span>
          </div>
          <Button variant="ghost" size="sm" className="gap-1.5 text-po-green">
            <ActivityIcon className="size-4" />
            <span>Activity</span>
          </Button>
        </header>

        <main className="flex min-h-0 flex-1 flex-col justify-between px-6 py-5">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
            <div className="ml-auto max-w-md rounded-2xl bg-po-panel px-4 py-3 text-sm text-po-hi">
              Move session settings into a bottom sheet so opening them never shifts the chat or closes Activity.
            </div>
            <div className="max-w-lg text-sm leading-relaxed text-po-text">
              The conversation stays anchored in place while session settings rise cleanly from the composer.
            </div>
          </div>

          <div className="mx-auto w-full max-w-2xl rounded-2xl border border-po-border bg-po-panel/80 p-3">
            <p className="px-1 pb-3 text-sm text-po-dim">Reply to {SESSION_NAME}...</p>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1">
                <Button variant="ghost" size="icon-md" aria-label="Attach" className="text-po-dim">
                  <PlusIcon className="size-4" />
                </Button>
                <SessionSettingsButton
                  open
                  label="Session settings"
                  summary="Plan · Goal · gpt-6.3-astra · low"
                  onToggle={noop}
                />
              </div>
              <Button variant="ghost" size="icon-md" aria-label="Send" className="text-po-dim">
                <SendIcon className="size-4" />
              </Button>
            </div>
          </div>
        </main>
      </div>

      {!phone ? (
        <aside className="flex w-80 shrink-0 flex-col border-l border-po-border-soft bg-po-rail">
          <div className="flex h-14 items-center justify-between border-b border-po-border-soft px-4">
            <span className="text-sm font-semibold text-po-hi">Activity</span>
            <span className="text-xs text-po-green">Open behind scrim</span>
          </div>
          <div className="flex flex-col gap-2 p-4 text-sm text-po-dim">
            <div className="rounded-lg border border-po-border-soft bg-po-panel p-3">
              <p className="font-medium text-po-hi">Plan</p>
              <p className="mt-1 text-xs text-po-dim">Session settings UX plan active</p>
            </div>
            <div className="rounded-lg border border-po-border-soft bg-po-panel p-3">
              <p className="font-medium text-po-hi">Files</p>
              <p className="mt-1 text-xs text-po-dim">ActivityDock stays open on desktop</p>
            </div>
          </div>
        </aside>
      ) : null}

      {container ? (
        <Sheet open>
          <SheetContent side="bottom" container={container} data-po-region="settings">
            <SessionSettings inSheet onClose={noop} />
          </SheetContent>
        </Sheet>
      ) : null}
    </div>
  );
}

function TriggerComparisonCard({ scheme }: { scheme: 'dark' | 'light' }) {
  return (
    <div
      style={themeStyle(scheme)}
      className="flex flex-col gap-5 rounded-xl border border-po-border bg-po-bg p-6 font-sans text-po-text"
    >
      <div className="flex items-baseline justify-between">
        <h2 className="text-base font-semibold text-po-hi">
          Composer trigger vs. global rail ({scheme === 'dark' ? 'po-nord-dark' : 'po-one-light'})
        </h2>
        <span className="text-xs text-po-dim">SlidersIcon (session) vs. GearIcon (global)</span>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
        <div className="flex flex-col gap-3 rounded-lg border border-po-border-soft bg-po-rail p-4">
          <span className="text-xs font-medium text-po-dim">Global rail footer</span>
          <Button variant="ghost" className="w-full justify-start gap-2 text-po-dim">
            <GearIcon className="size-4" />
            <span>Settings</span>
          </Button>
          <p className="text-xs text-po-dim">Keeps GearIcon for host and workspace settings.</p>
        </div>

        <div className="flex flex-col gap-3 rounded-lg border border-po-border-soft bg-po-panel p-4">
          <span className="text-xs font-medium text-po-dim">Composer: Idle (closed)</span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="icon-md" aria-label="Attach" className="text-po-dim">
              <PlusIcon className="size-4" />
            </Button>
            <SessionSettingsButton
              open={false}
              label="Session settings"
              summary="gpt-6.3-astra · low"
              onToggle={noop}
            />
          </div>
          <p className="text-xs text-po-dim">SlidersIcon in text-po-dim; tooltip says Session settings.</p>
        </div>

        <div className="flex flex-col gap-3 rounded-lg border border-po-border-soft bg-po-panel p-4">
          <span className="text-xs font-medium text-po-dim">Composer: 2 modes on (closed)</span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="icon-md" aria-label="Attach" className="text-po-dim">
              <PlusIcon className="size-4" />
            </Button>
            <SessionSettingsButton
              open={false}
              label="Session settings"
              summary="Plan · Goal · gpt-6.3-astra · low"
              onToggle={noop}
            />
          </div>
          <p className="text-xs text-po-dim">Active modes precede the model and thinking effort.</p>
        </div>

        <div className="flex flex-col gap-3 rounded-lg border border-po-border-soft bg-po-panel p-4">
          <span className="text-xs font-medium text-po-dim">Composer: Open</span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="icon-md" aria-label="Attach" className="text-po-dim">
              <PlusIcon className="size-4" />
            </Button>
            <SessionSettingsButton
              open
              label="Session settings"
              summary="Plan · Goal · gpt-6.3-astra · low"
              onToggle={noop}
            />
          </div>
          <p className="text-xs text-po-dim">
            bg-po-tint-green, text-po-green, border-po-edge-green (keeps focus ring).
          </p>
        </div>
      </div>
    </div>
  );
}

function TriggerActiveTarget() {
  return (
    <StoryFrame className="flex min-h-screen w-screen flex-col gap-6 bg-po-deep p-6 font-sans">
      <TriggerComparisonCard scheme="dark" />
      <TriggerComparisonCard scheme="light" />
    </StoryFrame>
  );
}

const meta = {
  title: 'Templates/ElegantSessionSettings',
  component: SessionSettingsTarget,
  tags: ['style-system'],
};
export default meta;

/** Desktop dark: bottom sheet with Model open over unshifted chat and open Activity dock. */
export const Playground = { render: () => <SessionSettingsTarget /> };
/** Desktop dark: bottom sheet with every row collapsed. */
export const Collapsed = { render: () => <SessionSettingsTarget open={null} /> };
/** Desktop light: bottom sheet with Agent open in po-one-light. */
export const AgentOpenLight = { render: () => <SessionSettingsTarget scheme="light" open="profile" /> };
/** Phone dark: full-width bottom sheet with safe-area padding over scrim at 390x844. */
export const PhoneDark = { render: () => <SessionSettingsTarget phone open={null} /> };
/** The trigger's state matrix without sheet occlusion (dark and light). */
export const TriggerActive = { render: () => <TriggerActiveTarget /> };

const recoveryReasons = {
  Interrupted: 'The connection closed. Check the receipt before trying again.',
  Cancelled: 'You stopped the consult. No answer was published.',
  Unavailable: 'You no longer have access to Reviewer v3.',
  'Pinned Cloud unavailable': 'This Cloud session cannot isolate Reviewer’s permissions yet.',
};
function ProfileTarget({ initial, scheme }: { initial: 'preview' | 'recovery' | 'handoff'; scheme: 'light' | 'dark' }) {
  const [phase, set] = useState<'preview' | 'working' | 'reply' | 'cancelled'>('preview');
  const [owner, asOwner] = useState(true);
  const [changed, handoff] = useState(false);
  const [checked, check] = useState(false);
  return (
    <main style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-base text-po-hi">
      <section className="mx-auto max-w-lg space-y-4 rounded-xl border border-po-border bg-po-panel p-5">
        <header>
          <p className="text-sm text-po-dim">Launch checklist · Session settings</p>
          <h1 className="mt-1 text-xl font-semibold">
            {initial === 'handoff'
              ? 'Change default assistant'
              : initial === 'recovery'
                ? 'Consult recovery'
                : 'Consult Reviewer · v3'}
          </h1>
        </header>
        {initial === 'handoff' ? (
          <>
            {['Acme Cloud · Organization profile', 'Acme Cloud · No profile'].map((title, i) => (
              <div key={title} className="border-t border-po-border-soft pt-3">
                <h2 className="font-semibold">{title}</h2>
                <p className="text-po-dim">
                  Unavailable ·{' '}
                  {i ? 'Shared Cloud rooms cannot adopt a personal profile.' : 'The profile is pinned to this session.'}
                </p>
              </div>
            ))}
            <div className="space-y-3 rounded-lg bg-po-tint-green p-4">
              <h2 className="font-semibold">Mini Studio · Unpinned</h2>
              <p>
                Only the owner can switch. This compacts earlier messages into a summary and makes Reviewer the default
                for future turns.
              </p>
              <label className="block">
                <input type="checkbox" checked={owner} disabled={changed} onChange={() => asOwner(!owner)} /> Viewing as
                owner
              </label>
              {changed ? (
                <output>Default changed to Reviewer.</output>
              ) : (
                <Button disabled={!owner} variant="primary" onClick={() => handoff(true)}>
                  Compact and switch to Reviewer
                </Button>
              )}
            </div>
          </>
        ) : initial === 'recovery' ? (
          <>
            <p>Reviewer · v3 only. Partial replies stay private. Nothing is sent to Maya.</p>
            {Object.entries(recoveryReasons).map(([title, reason]) => (
              <div key={title} className="border-t border-po-border-soft pt-3">
                <h2 className="font-semibold">{title}</h2>
                <p className="text-po-dim">{reason}</p>
                {title === 'Interrupted' &&
                  (checked ? (
                    <output>Receipt checked · No completed answer</output>
                  ) : (
                    <Button variant="ghost" onClick={() => check(true)}>
                      Check receipt
                    </Button>
                  ))}
              </div>
            ))}
          </>
        ) : (
          <>
            <p className="rounded-lg bg-po-tint-green p-4">What’s missing from the rollback plan?</p>
            {phase === 'reply' ? (
              <article>
                <strong className="text-po-green">[Consult: Reviewer · v3]</strong>
                <p className="mt-2">
                  Name a rollback owner and set a threshold. For example, roll back if errors exceed 1% for five
                  minutes.
                </p>
              </article>
            ) : (
              <dl className="space-y-2">
                <dt className="font-semibold">One turn only</dt>
                <dd>
                  Reviewer sees this question and the last two assistant turns. No People-only notes or attachments.
                </dd>
                <dt className="font-semibold">Read-only access</dt>
                <dd>Only Reviewer’s permitted tools. Neither profile saves memories.</dd>
                <dt className="font-semibold">Shared answer</dt>
                <dd>The completed reply joins the transcript for all 12 Acme Cloud members and future turns.</dd>
              </dl>
            )}
            <p className="text-sm text-po-dim">Maya stays the default assistant.</p>
            <footer className="flex flex-wrap justify-end gap-2">
              {phase === 'working' ? (
                <>
                  <Button variant="ghost" onClick={() => set('cancelled')}>
                    Cancel consult
                  </Button>
                  <Button onClick={() => set('reply')}>Preview completed reply</Button>
                </>
              ) : phase === 'cancelled' ? (
                <output>Cancelled · No reply published</output>
              ) : phase === 'preview' ? (
                <Button variant="primary" onClick={() => set('working')}>
                  Ask Reviewer once
                </Button>
              ) : null}
            </footer>
          </>
        )}
      </section>
    </main>
  );
}
export const ConsultPreviewAndReply = {
  tags: ['mockup'],
  render: () => <ProfileTarget initial="preview" scheme="light" />,
};
export const ConsultPreviewAndReplyDark = {
  tags: ['mockup'],
  render: () => <ProfileTarget initial="preview" scheme="dark" />,
};
export const ConsultRecoveryStates = {
  tags: ['mockup'],
  render: () => <ProfileTarget initial="recovery" scheme="light" />,
};
export const ConsultRecoveryStatesDark = {
  tags: ['mockup'],
  render: () => <ProfileTarget initial="recovery" scheme="dark" />,
};
export const HandoffCloudDisabledVsNodeOwner = {
  tags: ['mockup'],
  render: () => <ProfileTarget initial="handoff" scheme="light" />,
};
export const HandoffCloudDisabledVsNodeOwnerDark = {
  tags: ['mockup'],
  render: () => <ProfileTarget initial="handoff" scheme="dark" />,
};
