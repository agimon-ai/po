import type { ApiResult } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useState } from 'react';

import type {
  ObjectivesList,
  PageCorrection,
  PageDecision,
  PageDocument,
  PagePosition,
  ReportReply,
} from '../../../types/objectivesPage';
import {
  type Answer,
  type AnswerState,
  checkAnswer,
  type CorrectionState,
  type LoadProblem,
  type ObjectivesClient,
  problemOf,
  sendAnswer,
  sendCorrection,
} from './objectivesModel';

/** ponytail: polling, because no host revision covers pages and decisions. Subscribe when one does. */
const REFRESH_MS = 60_000;

/** Someone is watching for the answer, and it can come within seconds. */
export const WAITING_MS = 5_000;

/** The computer refuses a longer correction. */
export const MAX_CORRECTION = 2_000;

export type Loaded<T> =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly data: T }
  | { readonly state: 'problem'; readonly problem: LoadProblem };

type Reader<T> = (client: ObjectivesClient, signal: AbortSignal) => Promise<ApiResult<T>>;

/** `read` must be stable. A refresh that fails replaces what was shown, so an old number never looks current. */
function useLoaded<T>(
  client: ObjectivesClient | undefined,
  read: Reader<T>,
  every?: number,
  problem: typeof problemOf = problemOf,
) {
  const [loaded, setLoaded] = useState<Loaded<T>>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setLoaded({ state: 'loading' });
    if (!client) {
      setLoaded({ state: 'problem', problem: 'offline' });
      return undefined;
    }
    const controller = new AbortController();
    const load = async () => {
      const result = await read(client, controller.signal);
      if (controller.signal.aborted) return;
      setLoaded(result.ok ? { state: 'ready', data: result.data } : { state: 'problem', problem: problem(result) });
    };
    void load();
    const timer = every === undefined ? undefined : setInterval(() => void load(), every);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [client, read, every, problem, attempt]);
  return {
    loaded,
    retry: useCallback(() => setAttempt((count) => count + 1), []),
    /** Reads again without a loading state. A failed read changes nothing, so an open sheet and its draft stay. */
    refresh: useCallback(
      async (signal: AbortSignal) => {
        const result = await (client && read(client, signal).catch(() => undefined));
        if (!signal.aborted && result?.ok) setLoaded({ state: 'ready', data: result.data });
      },
      [client, read],
    ),
  };
}

const readList: Reader<ObjectivesList> = async (client, signal) => {
  const [decisions, views, overview] = await Promise.all([
    client.decisions({ signal }),
    client.views({ signal }),
    client.overview({ signal }),
  ]);
  if (!decisions.ok) return decisions;
  if (!views.ok) return views;
  // A computer on an older version has no alerts or reports. Any other failure is shown, never taken for none.
  if (!overview.ok && overview.status !== 404) return overview;
  const list = { decisions: decisions.data.decisions, ...views.data };
  return { ...views, data: overview.ok ? { ...list, ...overview.data } : list };
};

/** On a workspace, only what its own positions asked or made. */
export function inWorkspace(list: ObjectivesList, workspaceId: string | undefined): ObjectivesList {
  if (workspaceId === undefined) return list;
  const here = new Set(list.positions.filter((place) => place.workspaceId === workspaceId).map(({ id }) => id));
  return {
    ...list,
    decisions: list.decisions.filter(({ author }) => here.has(author.positionId)),
    views: list.views.filter(({ positionId }) => here.has(positionId)),
    ...(list.alerts ? { alerts: list.alerts.filter(({ positionId }) => here.has(positionId)) } : {}),
    ...(list.reports ? { reports: list.reports.filter(({ positionId }) => here.has(positionId)) } : {}),
  };
}

/** The list itself is never removed, so only a host without objectives, such as Po Cloud, answers 404. */
const listProblem: typeof problemOf = (result) => (result.status === 404 ? 'unavailable' : problemOf(result));

export const useObjectivesList = (client: ObjectivesClient | undefined) =>
  useLoaded(client, readList, REFRESH_MS, listProblem);

export function useAssistantPage(
  client: ObjectivesClient | undefined,
  { positionId, viewId, theme, frame }: { positionId: string; viewId: string; theme: 'light' | 'dark'; frame?: 'host' },
) {
  const read = useCallback<Reader<PageDocument>>(
    (current, signal) =>
      current.view({
        params: { positionId, viewId },
        query: { theme, ...(frame === undefined ? {} : { frame }) },
        signal,
      }),
    [positionId, viewId, theme, frame],
  );
  return useLoaded(client, read);
}

export function useReport(client: ObjectivesClient | undefined, positionId: string, start: string) {
  const read = useCallback<Reader<ReportReply>>(
    (current, signal) => current.report({ params: { positionId, start }, signal }),
    [positionId, start],
  );
  return useLoaded(client, read);
}

/** The draft lives outside the sheet, so closing the sheet or losing a reply never loses what was written. */
export function useCorrections(
  client: ObjectivesClient | undefined,
  page: PageDocument,
  refresh?: (signal: AbortSignal) => Promise<void>,
) {
  const [draft, setDraft] = useState({ text: '', correctionId: '' });
  const [state, setState] = useState<CorrectionState>('open');
  const [added, setAdded] = useState<readonly PageCorrection[]>([]);
  const loaded = page.corrections ?? [];
  const known = new Set(loaded.map(({ correctionId }) => correctionId));
  const corrections = [...added.filter(({ correctionId }) => !known.has(correctionId)), ...loaded];
  const waiting = corrections.some(({ answer }) => answer === undefined);
  // Not while words are being written: they are about the page that is shown.
  const follow = waiting && draft.text === '' ? refresh : undefined;
  useEffect(() => {
    if (!follow) return undefined;
    const controller = new AbortController();
    const timer = setInterval(() => void follow(controller.signal), WAITING_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [follow]);
  return {
    corrections,
    text: draft.text,
    state: state === 'sent' && !waiting ? 'open' : state,
    write: (text: string) => {
      // Changed words are a new correction, so they get an ID of their own.
      setDraft({ text, correctionId: '' });
      setState('open');
    },
    send: async () => {
      if (!client || state === 'sending' || !draft.text.trim()) return;
      const body = { text: draft.text, correctionId: draft.correctionId || crypto.randomUUID() };
      setDraft(body);
      setState('sending');
      const sent = await sendCorrection(client, page, body).catch(() => ({
        state: 'not-sent' as const,
        saved: undefined,
      }));
      setState(sent.state);
      const { saved } = sent;
      if (!saved) return;
      setAdded((before) => [saved, ...before]);
      setDraft({ text: '', correctionId: '' });
    },
  };
}

export function useDecision(client: ObjectivesClient | undefined, decisionId: string) {
  const read = useCallback<Reader<{ decision: PageDecision; positions: readonly PagePosition[] }>>(
    (current, signal) => current.decision({ params: { id: decisionId }, signal }),
    [decisionId],
  );
  const { loaded, retry } = useLoaded(client, read);
  const [state, setState] = useState<AnswerState>('open');
  const [last, setLast] = useState<Answer>();
  const decision = loaded.state === 'ready' ? loaded.data.decision : undefined;
  const run = async (
    start: 'sending' | 'checking',
    work: (current: ObjectivesClient, item: PageDecision) => Promise<AnswerState>,
  ) => {
    if (!client || !decision || state === 'sending' || state === 'checking') return;
    setState(start);
    // A transport that throws tells nothing about what was saved.
    setState(await work(client, decision).catch(() => 'unknown' as const));
  };
  const saved: Partial<Record<PageDecision['state'], AnswerState>> = {
    applied: 'approved',
    declined: 'declined',
    cancelled: 'changed',
  };
  return {
    loaded,
    retry,
    state: state === 'open' && decision ? (saved[decision.state] ?? state) : state,
    /** The answer that is known to be unsaved, so its button can offer to send it again. */
    unsent: state === 'not-sent' ? last : undefined,
    answer: (answer: Answer) => {
      setLast(answer);
      void run('sending', (current, item) => sendAnswer(current, item, answer, () => setState('checking')));
    },
    check: () => void run('checking', checkAnswer),
  };
}

/** Approve and decline are shown while the answer is unsaved, and locked while that is being found out. */
export const mayAnswer = (state: AnswerState): boolean =>
  state === 'open' || state === 'sending' || state === 'checking' || state === 'not-sent' || state === 'not-verified';
