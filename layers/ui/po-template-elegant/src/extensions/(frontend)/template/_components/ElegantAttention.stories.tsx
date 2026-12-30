import {
  ActivityIcon,
  Avatar,
  AvatarImage,
  Button,
  CheckIcon,
  CloseIcon,
  HelpIcon,
  ShieldIcon,
  TaskIcon,
} from '@agimon-ai/po-web-components';
import { StoryFrame, storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import face from './moth-face.png';

export const meta = { title: 'Templates/Elegant/Needs you', tags: ['style-system', 'mockup', 'web'] };
export default meta;
const idleMs = 15000;
const places = [
  ['Kiama', 'Walk from the station to the harbour, then follow the coast to the lighthouse.'],
  ['Newcastle', 'Start with breakfast on Darby Street and spend the afternoon by the ocean.'],
  [
    'Getting there',
    'Both towns have direct trains from Sydney. I’ll check the timetable once you choose a destination.',
  ],
  ['What to bring', 'Pack a light jacket, comfortable shoes and a refillable water bottle.'],
  ['If it rains', 'Keep the afternoon flexible for galleries, cafés or a long lunch.'],
  ['Before you go', 'Check the weather and weekend trackwork the day before departure.'],
];
type SceneProps = {
  light?: boolean;
  questionOnly?: boolean;
  approvalOnly?: boolean;
  unanchored?: boolean;
  revised?: boolean;
  offline?: boolean;
  scrolled?: boolean;
  deferred?: boolean;
  mobileActivity?: boolean;
};
// Independent local fixtures. Visibility only changes placement, never the decision.
function Attention({
  light,
  questionOnly,
  approvalOnly,
  unanchored,
  revised,
  offline,
  scrolled,
  deferred,
  mobileActivity,
}: SceneProps) {
  const feed = useRef<HTMLDivElement>(null);
  const question = useRef<HTMLFormElement>(null);

  const [notes, setNotes] = useState('');
  const [away, setAway] = useState(Boolean(scrolled));
  const [draft, setDraft] = useState(scrolled ? 'Kiama' : '');
  const [answer, setAnswer] = useState('');
  const [decision, setDecision] = useState('');
  const [parked, setParked] = useState(Boolean(deferred));
  const [reading, setReading] = useState(false);
  const [hover, setHover] = useState(false);
  const [open, setOpen] = useState(true);
  const [mobile, setMobile] = useState(Boolean(mobileActivity));
  const [expanded, setExpanded] = useState(Boolean(offline));
  const showQuestion = !approvalOnly && (away || unanchored) && !answer;
  const showApproval = !questionOnly && !decision;
  const count = Number(showQuestion) + Number(showApproval);
  useLayoutEffect(() => {
    if (scrolled && feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [scrolled]);
  useEffect(() => {
    const root = feed.current,
      card = question.current;
    if (!root || !card || answer || unanchored) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry && root.clientHeight) setAway(!entry.isIntersecting);
      },
      { root },
    );
    observer.observe(card);
    return () => observer.disconnect();
  }, [answer, unanchored]);
  useEffect(() => {
    if (questionOnly || mobile || parked || decision || reading || hover) return;
    const timer = setTimeout(() => setParked(true), idleMs);
    return () => clearTimeout(timer);
  }, [questionOnly, mobile, parked, decision, reading, hover]);
  function returnToQuestion() {
    setMobile(false);
    requestAnimationFrame(() => {
      question.current?.scrollIntoView({ block: 'center' });
      question.current?.querySelector('input')?.focus({ preventScroll: true });
    });
  }
  function approvalActions() {
    return (
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={offline}
          className="min-h-11"
          variant="primary"
          onClick={() => setDecision('Approved in preview')}
        >
          Approve
        </Button>
        <Button disabled={offline} className="min-h-11" onClick={() => setDecision('Rejected in preview')}>
          Reject
        </Button>
      </div>
    );
  }
  const questionForm = (
    <form
      ref={question}
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.trim()) setAnswer([draft.trim(), notes.trim()].filter(Boolean).join(' · '));
      }}
    >
      <label htmlFor="destination" className="text-xl font-semibold text-po-hi">
        Which trip sounds better?
      </label>
      <div className="flex flex-wrap gap-2">
        {['Kiama', 'Newcastle'].map((name) => (
          <Button
            type="button"
            key={name}
            aria-pressed={draft === name}
            className="min-h-11 gap-2 aria-pressed:border-po-green aria-pressed:text-po-hi"
            onClick={() => setDraft(name)}
          >
            {draft === name && <CheckIcon className="size-4 text-po-green" />}
            {name}
          </Button>
        ))}
      </div>
      <input
        className="min-h-11 min-w-0 rounded-lg border border-po-border bg-po-panel px-3 focus:border-po-green"
        id="destination"
        placeholder="Or write your own answer"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <label className="flex flex-col gap-1">
        Notes (optional)
        <textarea
          rows={2}
          className="min-h-11 min-w-0 rounded-lg border border-po-border bg-po-panel p-2"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </label>
      <Button variant="primary" type="submit" disabled={!draft.trim()} className="min-h-11 self-start">
        Send answer
      </Button>
    </form>
  );
  const approvalText = (
    <>
      <strong className="text-po-hi">Add a reminder to your calendar?</strong>
      <p className="text-sm">
        “Check train times” · {revised ? 'Friday at 8 pm (was 6 pm)' : 'Friday at 6 pm'}
        <br />
        Personal calendar · No guests
        {revised && <strong className="block">Time changed. Review again.</strong>}
        {offline && <strong className="block">Offline. Reconnect to decide.</strong>}
      </p>
    </>
  );
  return (
    <div
      style={storyTheme(light ? 'light' : 'dark')}
      className="flex h-screen flex-col bg-po-bg text-base text-po-text"
    >
      <header className="flex items-center justify-between border-b border-po-border px-4 py-2">
        <strong className="text-po-hi">Weekend away</strong>
        <Button
          variant="ghost"
          className="min-h-11 gap-2"
          onClick={() => {
            if (window.matchMedia('(min-width: 48rem)').matches) setOpen(!open);
            else setMobile(!mobile);
          }}
        >
          <ActivityIcon className="size-5" />
          Activity{' '}
          {count > 0 && <span className="rounded-full bg-po-panel px-2 text-sm font-semibold text-po-hi">{count}</span>}
        </Button>
      </header>
      <div className="flex min-h-0 flex-1">
        <div className={mobile ? 'hidden min-w-0 flex-1 flex-col md:flex' : 'flex min-w-0 flex-1 flex-col'}>
          <section ref={feed} aria-label="Conversation" className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto flex max-w-2xl flex-col gap-6 px-5 py-6">
              <div className="flex items-center gap-3">
                <Avatar className="size-11 bg-po-panel">
                  <AvatarImage src={face} alt="" />
                </Avatar>
                <strong>Moth</strong>
              </div>
              {answer ? <output>Your answer: {answer}</output> : !approvalOnly && !unanchored && questionForm}
              <h2 className="border-t border-po-border pt-6 text-xl font-semibold text-po-hi">A weekend by the sea</h2>
              <div className="flex min-h-screen flex-col gap-6">
                {places.map(([name, copy]) => (
                  <article key={name} className="space-y-2 pb-4 leading-relaxed">
                    <h3 className="font-semibold text-po-hi">{name}</h3>
                    <p>{copy}</p>
                  </article>
                ))}
              </div>
            </div>
          </section>
          {showApproval && !parked && (
            <section
              onMouseEnter={() => setHover(true)}
              onMouseLeave={() => setHover(false)}
              onFocus={() => setReading(true)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) setReading(false);
              }}
              className="max-h-2/3 overflow-y-auto border-t border-po-border bg-po-panel p-4"
            >
              <div className="mx-auto flex max-w-2xl flex-col gap-3">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <ShieldIcon className="size-4" />
                  Approval needed
                </div>
                {approvalText}
                <div className="flex flex-wrap gap-2">
                  {approvalActions()}
                  <Button variant="ghost" className="min-h-11" onClick={() => setParked(true)}>
                    Later
                  </Button>
                </div>
                <p className="text-sm text-po-dim">
                  Moves to Activity after 15 seconds of inactivity. Nothing changes without approval.
                </p>
              </div>
            </section>
          )}
          {!questionOnly && (
            <output className="px-5 py-3 text-sm text-po-dim">
              {decision ||
                (parked
                  ? 'Approval waiting in Activity. Nothing has been added.'
                  : 'Preview only. Your calendar won’t change.')}
            </output>
          )}
          <input
            aria-label="Message Moth"
            placeholder="Message Moth"
            className="mx-4 mb-3 min-h-11 rounded-xl border border-po-border bg-po-panel px-3"
          />
        </div>
        <aside
          aria-label="Activity"
          data-mobile={mobile}
          data-open={open}
          className="hidden w-full overflow-y-auto border-l border-po-border bg-po-rail p-4 max-md:data-[mobile=true]:block md:w-80 md:data-[open=true]:block"
        >
          <div className="mb-4 flex items-center justify-between">
            <h2 className="flex items-center gap-2 font-semibold text-po-hi">
              <ActivityIcon className="size-5" />
              Activity
            </h2>
            <Button
              variant="ghost"
              aria-label="Close activity"
              className="size-11"
              onClick={() => {
                if (window.matchMedia('(min-width: 48rem)').matches) setOpen(false);
                else setMobile(false);
              }}
            >
              <CloseIcon className="size-5" />
            </Button>
          </div>
          {count > 0 && (
            <section className="mb-4 rounded-xl border border-po-border px-4">
              <h3 className="pt-4 font-semibold text-po-hi">Needs you · {count}</h3>
              {showQuestion && (
                <div className="flex flex-col gap-2 py-4">
                  <div className="flex items-center gap-2 text-sm text-po-magenta">
                    <HelpIcon className="size-4" />
                    Question from Moth
                  </div>
                  {unanchored ? (
                    questionForm
                  ) : (
                    <>
                      <strong>Which trip sounds better?</strong>
                      {draft && <span className="text-sm text-po-dim wrap-anywhere">Draft: {draft}</span>}
                      <Button className="min-h-11" onClick={returnToQuestion}>
                        Return to question
                      </Button>
                    </>
                  )}
                </div>
              )}
              {showApproval && (
                <div className="flex flex-col gap-2 border-t border-po-border py-4">
                  <div className="flex items-center gap-2 text-sm">
                    <ShieldIcon className="size-4" />
                    Approval needed
                  </div>
                  {approvalText}
                  {parked &&
                    (expanded ? (
                      approvalActions()
                    ) : (
                      <Button className="min-h-11" onClick={() => setExpanded(true)}>
                        Review
                      </Button>
                    ))}
                </div>
              )}
            </section>
          )}
          {decision && <output className="mb-4">{decision}</output>}
          <section className="space-y-3 rounded-xl border border-po-border p-4">
            <h3 className="flex items-center gap-2 font-semibold text-po-hi">
              <TaskIcon className="size-5" />
              Tasks
            </h3>
            <p className="text-sm text-po-dim">1 of 2 done</p>
            <p>Compare destinations</p>
            <p>Plan the journey</p>
          </section>
        </aside>
      </div>
    </div>
  );
}
function target(props: SceneProps) {
  return (
    <StoryFrame className="h-screen w-screen">
      <Attention {...props} />
    </StoryFrame>
  );
}
export const Playground = { render: () => target({}) };
export const InActivity = { render: () => target({ scrolled: true, deferred: true }) };
export const PhoneActivity = { render: () => target({ scrolled: true, deferred: true, mobileActivity: true }) };
export const QuestionAway = { render: () => target({ scrolled: true }) };

export const InlineQuestionLight = { render: () => target({ questionOnly: true, light: true }) };
export const InlineQuestionDark = { render: () => target({ questionOnly: true, light: false }) };
export const AwayLight = {
  render: () => target({ questionOnly: true, scrolled: true, mobileActivity: true, light: true }),
};
export const AwayDark = {
  render: () => target({ questionOnly: true, scrolled: true, mobileActivity: true, light: false }),
};
export const UnanchoredLight = {
  render: () => target({ questionOnly: true, unanchored: true, mobileActivity: true, light: true }),
};
export const UnanchoredDark = {
  render: () => target({ questionOnly: true, unanchored: true, mobileActivity: true, light: false }),
};
export const PromptLight = { render: () => target({ approvalOnly: true, light: true }) };
export const PromptDark = { render: () => target({ approvalOnly: true, light: false }) };
export const DeferredLight = {
  render: () => target({ approvalOnly: true, deferred: true, mobileActivity: true, light: true }),
};
export const DeferredDark = {
  render: () => target({ approvalOnly: true, deferred: true, mobileActivity: true, light: false }),
};
export const RevisedLight = { render: () => target({ approvalOnly: true, revised: true, light: true }) };
export const RevisedDark = { render: () => target({ approvalOnly: true, revised: true, light: false }) };
export const OfflineLight = {
  render: () => target({ approvalOnly: true, offline: true, deferred: true, mobileActivity: true, light: true }),
};
export const OfflineDark = {
  render: () => target({ approvalOnly: true, offline: true, deferred: true, mobileActivity: true, light: false }),
};
