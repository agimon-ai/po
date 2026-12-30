import { createLiveValue, type SessionLive, type SessionServiceState } from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ ref: undefined as unknown }));

// Only the wire is replaced: the paged reader, both frame routes and the session store are the real ones.
vi.mock('@agimon-ai/po-core/protocolTransport', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/protocolTransport')>()),
  createProtocolClient: () => ({
    connected: true,
    updateRequired: false,
    hold: () => fake.ref,
    connect: async () => undefined,
    disconnect: () => undefined,
    dispose: () => undefined,
    reportError: () => undefined,
    onConnectionStateChange: () => () => undefined,
  }),
}));

import {
  applySessionsSnapshot,
  observeTranscriptViewport,
  resetSessions,
  resetSessionStores,
  sessionStoreFor,
} from '@agimon-ai/po-web-dashboard';

import { startProtocolRuntime } from '../../src/web/app/protocolRuntime';
import { watchSessionTranscript } from '../../src/web/app/sessionTranscriptWatch';
import { scheduleTail } from '../../src/web/app/tailScheduler';

const id = 'streamed';
/** What the server holds at the end, with text that a lossy join or re-encode would change. */
const chunks = Array.from({ length: 50 }, (_, index) => `${index} é 👩‍💻 \u0000\r\n\t`);
const serverText = chunks.join('');

let hidden: boolean;
let frames: Map<number, () => void>;
let page: EventTarget;
let state: ReturnType<typeof createLiveValue<SessionServiceState>>;
let stops: Array<() => void>;

function paint(): void {
  const due = [...frames.values()];
  frames.clear();
  for (const run of due) run();
}

function setHidden(value: boolean): void {
  hidden = value;
  page.dispatchEvent(new Event('visibilitychange'));
}

function stream(text: string): void {
  state.change((draft) => {
    draft.live = {
      phase: 'turn',
      message: { role: 'assistant', content: [{ type: 'text', text }], model: 'test', timestamp: 1 },
      tools: {},
    } satisfies SessionLive;
  });
}

function streamChunks(from: number, to: number): void {
  for (let end = from + 1; end <= to; end++) stream(chunks.slice(0, end).join(''));
}

/** The server commits the message, then ends it, as one publication. */
function complete(): void {
  const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: serverText }], timestamp: 1 };
  state.change((draft) => {
    delete draft.live;
    draft.presentation = {
      revision: 2,
      dropped: 0,
      events: [
        { sequence: 1, frame: { type: 'entry_appended', entry: { type: 'message', id: 'answer', message } } },
        { sequence: 2, frame: { type: 'message_end', entryId: 'answer', message } },
      ],
      projections: [],
    };
  });
}

function countCommits(): () => number {
  let commits = 0;
  const subscription = sessionStoreFor(id).subscribe(() => {
    commits++;
  });
  stops.push(() => subscription.unsubscribe());
  return () => commits;
}

const answer = () => sessionStoreFor(id).state.entries.filter((entry) => entry.kind === 'assistant');

beforeEach(async () => {
  hidden = false;
  frames = new Map();
  stops = [];
  page = new EventTarget();
  Object.defineProperty(page, 'hidden', { get: () => hidden });
  let handle = 0;
  vi.stubGlobal('window', { location: {} });
  vi.stubGlobal('document', page);
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
    frames.set(++handle, run);
    return handle;
  });
  vi.stubGlobal('cancelAnimationFrame', (due: number) => frames.delete(due));
  const emptyPage = {
    entries: [],
    context: [],
    olderCursor: null,
    newerCursor: null,
    startCursor: null,
    endCursor: null,
    generation: 0,
    revision: 0,
  };
  const api = await import('@agimon-ai/po-web-dashboard');
  vi.spyOn(api, 'readDormantTranscriptItems').mockResolvedValue({ ...emptyPage, items: [] } as never);
  state = createLiveValue<SessionServiceState>({
    snapshot: { fastMode: false, locked: false },
    presentation: { revision: 0, dropped: 0, events: [], projections: [] },
  });
  fake.ref = {
    ready: Promise.resolve(),
    state,
    alive: { value: true, subscribe: () => () => undefined },
    onStatus: () => () => undefined,
    release: () => undefined,
  };
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  resetSessionStores();
  resetSessions();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const routes: Record<string, () => () => void> = {
  'the focused protocol binding': () => {
    const runtime = startProtocolRuntime({} as Location);
    runtime.focus(id);
    return () => runtime.stop();
  },
  'a watched child session': () => {
    applySessionsSnapshot({ sessions: [{ id, createdAt: '2026-01-01' }] });
    return watchSessionTranscript(id);
  },
};

describe.each(Object.entries(routes))('streamed text through %s', (_name, open) => {
  beforeEach(async () => {
    stops.push(observeTranscriptViewport(id, {} as Element), open());
    // Lets the history page and the binding settle, so later publications are live ones.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    paint();
  });

  it('commits 50 updates once per frame and ends with the server text', () => {
    const commits = countCommits();
    streamChunks(0, 50);
    expect(commits()).toBe(0);
    expect(frames.size).toBe(1);
    paint();
    expect(commits()).toBe(1);
    expect(answer()).toMatchObject([{ text: serverText, streaming: true }]);
    complete();
    expect(answer()).toMatchObject([{ id: 'answer', text: serverText, streaming: false }]);
  });

  it('folds pending text before the message completes and ignores the late frame', () => {
    streamChunks(0, 50);
    complete();
    const completed = sessionStoreFor(id).state;
    expect(answer()).toMatchObject([{ id: 'answer', text: serverText, streaming: false }]);
    paint();
    expect(sessionStoreFor(id).state).toBe(completed);
  });

  it('keeps every update when the tab hides mid-stream', () => {
    const commits = countCommits();
    streamChunks(0, 20);
    setHidden(true);
    expect(commits()).toBe(1);
    expect(answer()).toMatchObject([{ text: chunks.slice(0, 20).join('') }]);
    expect(frames.size).toBe(0);
    streamChunks(20, 50);
    expect(frames.size).toBe(0);
    expect(answer()).toMatchObject([{ text: serverText }]);
    complete();
    setHidden(false);
    expect(answer()).toMatchObject([{ id: 'answer', text: serverText, streaming: false }]);
  });
});

describe('scheduleTail', () => {
  it('runs each flush once, whichever of the frame and hiding comes first', () => {
    const first = vi.fn();
    const second = vi.fn();
    scheduleTail(first);
    scheduleTail(second);
    setHidden(false);
    expect(first).not.toHaveBeenCalled();
    setHidden(true);
    paint();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    setHidden(false);
    const third = vi.fn();
    scheduleTail(third);
    paint();
    setHidden(true);
    expect(third).toHaveBeenCalledOnce();
  });
});
