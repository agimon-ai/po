import {
  Avatar,
  AvatarImage,
  AvatarFallback,
  Button,
  EmptyState,
  SendIcon,
  CheckIcon,
} from '@agimon-ai/po-web-components';
import { StoryFrame, storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useEffect, useRef, useState } from 'react';

import body from './moth-body.png';
import face from './moth-face.png';

export const meta = { title: 'Templates/Elegant/Crew conversation', tags: ['style-system', 'mockup', 'web'] };
export default meta;

type Phase = 'start' | 'question' | 'working' | 'ready' | 'blocked' | 'stopped';
const trips = [
  {
    name: 'Kiama',
    detail: '2 hours by train · Coastal walks',
    plan: 'Walk the coast on Saturday. Visit the farmers market on Sunday.',
  },
  {
    name: 'Newcastle',
    detail: '3 hours by train · Cafés and galleries',
    plan: 'Explore the galleries on Saturday. Have brunch by the beach on Sunday.',
  },
];
const prompt = 'Plan a weekend by the sea.';
function Portrait({ full = false, working = false }: { full?: boolean; working?: boolean }) {
  return (
    <Avatar aria-hidden="true" className={full ? 'size-20 bg-po-panel' : 'size-11 bg-po-panel'}>
      <AvatarImage
        className="object-contain p-1"
        data-crew-motion={working ? (full ? 'breathe' : 'nod') : undefined}
        src={full ? body : face}
        alt=""
      />
      <AvatarFallback>M</AvatarFallback>
      {working && (
        <svg viewBox="0 0 44 44" className="absolute inset-0 size-full text-po-green" data-crew-motion="turn">
          <circle
            cx="22"
            cy="22"
            r="21"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeDasharray="36 96"
            strokeLinecap="round"
          />
        </svg>
      )}
    </Avatar>
  );
}

// Local interaction fixtures only. No requests, permissions or live messages.
function Scene({
  initial,
  dark,
  full,
  translated,
}: {
  translated: boolean;
  initial: Phase;
  dark: boolean;
  full: boolean;
}) {
  const [phase, setPhase] = useState(initial);
  const examples = translated
    ? [
        'Lên kế hoạch cho một chuyến đi biển cuối tuần bằng tàu hỏa.',
        'Gợi ý thực đơn cho cả tuần với những món dễ chuẩn bị.',
      ]
    : [prompt, 'Help me plan dinners for the week.'];
  const [draft, setDraft] = useState(translated ? 'Tôi muốn đi cùng gia đình' : '');
  const [replacement, setReplacement] = useState(translated ? examples[0] : undefined);
  const [showCue, setShowCue] = useState(false);
  const [request, setRequest] = useState(prompt);
  const [choice, setChoice] = useState(trips[0]!);
  const [answer, setAnswer] = useState(initial === 'working' || initial === 'ready' ? choice.name : '');
  const field = useRef<HTMLInputElement>(null);
  const working = phase === 'working';
  const asking = phase === 'question';
  const theme = storyTheme(dark ? 'dark' : 'light');
  useEffect(() => {
    if (!working) return;
    const timer = setTimeout(() => setShowCue(true), 400);
    return () => clearTimeout(timer);
  }, [working]);
  function insert(text: string) {
    setDraft(text);
    setReplacement(undefined);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(text.length, text.length);
    });
  }
  function submit(message: string) {
    if (!message.trim() || working) return;
    if (asking) {
      setAnswer(message.trim());
      setPhase('working');
    } else {
      setRequest(message.trim());
      setAnswer('');
      setPhase('question');
    }
    setDraft('');
    setReplacement(undefined);
  }
  return (
    <div style={theme} className="flex h-screen w-full flex-col bg-po-bg text-base leading-relaxed text-po-text">
      <style>{`
 @keyframes crew-nod { 0%,65%,100% { transform:rotate(0) } 78% { transform:rotate(-5deg) } 90% { transform:rotate(1deg) } }
 @keyframes crew-breathe { 50% { transform:scaleY(1.035) translateY(-1px) } }
 @keyframes crew-turn { to { transform:rotate(360deg) } }
 @media (prefers-reduced-motion:no-preference) {
 [data-crew-motion="nod"] { animation:crew-nod 2.4s ease-in-out infinite }
 [data-crew-motion="breathe"] { animation:crew-breathe 3s ease-in-out infinite }
 [data-crew-motion="turn"] { animation:crew-turn 2.4s linear infinite }
 }
`}</style>
      <header className="flex items-center justify-between gap-3 border-b border-po-border px-5 py-4">
        <h1 className="font-semibold text-po-hi">{translated ? 'Kỳ nghỉ cuối tuần' : 'Weekend away'}</h1>
        {asking && (
          <span className="rounded-full bg-po-tint-magenta px-3 py-1 text-sm font-medium text-po-magenta">
            Needs your answer
          </span>
        )}
      </header>
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 overflow-y-auto px-4 py-6 sm:px-8 sm:py-10">
        {phase === 'start' ? (
          <div className="my-auto flex flex-col items-center gap-4">
            <Portrait full />
            <EmptyState
              size="page"
              surface="plain"
              title={translated ? 'Tôi có thể giúp gì cho bạn?' : 'What can I help with?'}
              description={
                translated
                  ? 'Nhắn cho Moth hoặc chọn một ví dụ để bắt đầu.'
                  : 'Tell Moth what you’d like to do, or start with an example.'
              }
            >
              <div className="flex flex-col gap-2">
                {examples.map((example) => (
                  <Button
                    key={example}
                    className="h-auto min-h-11 whitespace-normal"
                    onClick={() => (draft ? setReplacement(example) : insert(example))}
                  >
                    {example}
                  </Button>
                ))}
                {replacement && (
                  <div className="flex flex-wrap justify-center gap-2">
                    <p className="w-full">
                      {translated ? 'Thay nội dung đang viết bằng ví dụ này?' : 'Replace your draft with this example?'}
                    </p>
                    <Button className="min-h-11" onClick={() => insert(draft)}>
                      {translated ? 'Viết tiếp' : 'Keep writing'}
                    </Button>
                    <Button className="min-h-11" onClick={() => insert(replacement)}>
                      {translated ? 'Dùng ví dụ' : 'Use example'}
                    </Button>
                  </div>
                )}
              </div>
            </EmptyState>
          </div>
        ) : (
          <>
            <p className="max-w-full self-end rounded-2xl bg-po-panel px-4 py-3 wrap-anywhere">{request}</p>
            {answer && <p className="max-w-full self-end rounded-2xl bg-po-panel px-4 py-3 wrap-anywhere">{answer}</p>}
            <div className="flex items-center gap-3">
              <Portrait working={working && showCue} full={full} />
              <div>
                <strong className="text-po-hi">Moth</strong>
                <output className="block">
                  {asking
                    ? 'I found two places you can reach by train.'
                    : working
                      ? showCue
                        ? 'Comparing train times…'
                        : 'I’ll check the trains.'
                      : phase === 'ready'
                        ? choice.plan
                        : phase === 'blocked'
                          ? 'I couldn’t check the train times.'
                          : 'Stopped looking up train times.'}
                </output>
              </div>
            </div>
            <div className="flex flex-col gap-5 sm:pl-14">
              <details>
                <summary className="min-h-11 w-fit cursor-pointer py-2.5 text-sm text-po-dim">View activity</summary>
                <p className="text-sm">Compared coastal towns with direct trains from Sydney.</p>
              </details>
              {asking && (
                <>
                  <fieldset className="flex flex-col gap-3">
                    <legend className="mb-3 text-xl font-semibold text-po-hi">Which trip sounds better?</legend>
                    {trips.map((trip) => (
                      <label
                        key={trip.name}
                        className={
                          choice === trip
                            ? 'flex cursor-pointer items-center gap-4 rounded-xl border border-po-green bg-po-panel p-4'
                            : 'flex cursor-pointer items-center gap-4 rounded-xl border border-po-border p-4 hover:bg-po-panel'
                        }
                      >
                        <input
                          type="radio"
                          name="destination"
                          className="size-5 shrink-0 appearance-none rounded-full border-2 border-po-dim checked:border-po-green checked:bg-po-green checked:ring-2 checked:ring-po-panel checked:ring-inset focus-visible:outline-2 focus-visible:outline-po-green forced-colors:appearance-auto"
                          checked={choice === trip}
                          onChange={() => setChoice(trip)}
                        />
                        <span>
                          <strong className="block text-po-hi">{trip.name}</strong>
                          {trip.detail}
                        </span>
                      </label>
                    ))}
                  </fieldset>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      className="min-h-11"
                      disabled={!!draft.trim()}
                      onClick={() => submit(choice.name)}
                    >
                      Send answer
                    </Button>
                    <Button variant="ghost" className="min-h-11" onClick={() => field.current?.focus()}>
                      Something else
                    </Button>
                  </div>
                </>
              )}
              {working && (
                <Button
                  className="min-h-11 self-start"
                  onClick={() => {
                    setShowCue(false);
                    setPhase('stopped');
                  }}
                >
                  Stop
                </Button>
              )}
              {(phase === 'blocked' || phase === 'stopped') && (
                <Button variant="primary" className="min-h-11 self-start" onClick={() => setPhase('working')}>
                  {phase === 'blocked' ? 'Try again' : 'Resume'}
                </Button>
              )}
              {phase === 'ready' && (
                <article>
                  <h2 className="flex items-center gap-2 text-xl font-semibold text-po-hi">
                    <CheckIcon className="size-5 text-po-green" />
                    Your weekend in {choice.name}
                  </h2>
                </article>
              )}
            </div>
          </>
        )}
      </main>
      <form
        className="mx-auto w-full max-w-3xl px-4 pb-5 sm:px-8"
        onSubmit={(event) => {
          event.preventDefault();
          submit(draft);
        }}
      >
        <div className="flex items-center gap-2 rounded-2xl border border-po-border p-2 pl-4 focus-within:border-po-green">
          <input
            ref={field}
            className="min-h-11 min-w-0 flex-1 bg-transparent outline-none placeholder:text-po-dim"
            value={draft}
            aria-label={translated ? 'Nhắn cho Moth' : 'Message Moth'}
            placeholder={asking ? 'Write your own answer' : 'Message Moth'}
            onChange={(event) => {
              setDraft(event.target.value);
              setReplacement(undefined);
            }}
          />
          <Button
            type="submit"
            aria-label={translated ? 'Gửi tin nhắn' : 'Send message'}
            disabled={!draft.trim() || working}
            variant={draft.trim() && !working ? 'primary' : 'ghost'}
            className="size-11 rounded-full"
          >
            <SendIcon className="size-5" />
          </Button>
        </div>
      </form>
    </div>
  );
}
function target(initial: Phase, dark = false, full = false, translated = false) {
  return (
    <StoryFrame className="h-screen w-screen">
      <Scene translated={translated} initial={initial} dark={dark} full={full} />
    </StoryFrame>
  );
}
export const Playground = { render: () => target('question', true) };
export const Light = { render: () => target('question') };
export const Empty = { render: () => target('start') };
export const Working = { render: () => target('working') };
export const FullBody = { render: () => target('working', true, true) };
export const Ready = { render: () => target('ready') };
export const Failure = { render: () => target('blocked', true) };
export const WelcomeLight = { render: () => target('start', false) };
export const WelcomeDark = { render: () => target('start', true) };
export const DraftLight = { render: () => target('start', false, false, true) };
export const DraftDark = { render: () => target('start', true, false, true) };
export const WorkingLight = { render: () => target('working', false) };
export const WorkingDark = { render: () => target('working', true) };
export const ReadyLight = { render: () => target('ready', false) };
export const ReadyDark = { render: () => target('ready', true) };
export const BlockedLight = { render: () => target('blocked', false) };
export const BlockedDark = { render: () => target('blocked', true) };
