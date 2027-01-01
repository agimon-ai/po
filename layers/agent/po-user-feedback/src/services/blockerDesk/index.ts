import { FEEDBACK_RETENTION_MS, FEEDBACK_TEXT } from '../../constants/feedback';
import { FeedbackInputError } from '../../dataTypes/feedbackErrors';
import { createBlockerDuty } from '../blockerDuty';
import type { BlockerRecord, BlockerResult } from '../blockerStore/type';
import type { BlockerDesk, BlockerDeskChart, BlockerDeskOptions } from './type';

const REFUSED: Record<Extract<BlockerResult, { ok: false }>['reason'], string> = {
  'not-found': FEEDBACK_TEXT.blockerNotFound,
  finished: FEEDBACK_TEXT.blockerFinished,
  changed: FEEDBACK_TEXT.blockerChanged,
  'not-asked': FEEDBACK_TEXT.blockerNotAsked,
};

export async function createBlockerDesk(options: BlockerDeskOptions): Promise<BlockerDesk> {
  const { store } = options;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  let chart: BlockerDeskChart | undefined;
  let revision = 0;
  let writing = 0;
  const write = async <T>(work: () => Promise<T>) => {
    writing++;
    try {
      return await work();
    } finally {
      writing--;
      changed();
    }
  };
  const changed = () => {
    revision++;
    for (const listener of listeners) listener();
  };
  await store.cleanup(now() - FEEDBACK_RETENTION_MS);
  const duty = createBlockerDuty({ store, now, onError: options.onError, onSent: changed, onDeadline: changed });

  const holderOf = (positionId: string) => {
    const seat = chart?.list().find(({ id }) => id === positionId);
    return seat?.tenureOpen ? seat.holderSessionId : undefined;
  };
  const isAuthor = (sessionId: string, { author, sessionId: raisedBy }: BlockerRecord) =>
    author ? holderOf(author.positionId) === sessionId : raisedBy === sessionId;
  const seatOf = (sessionId: string) => {
    const check = chart?.verifyCaller({ sessionId, main: true });
    return check?.ok ? check.position : undefined;
  };
  const isAsked = ({ revision, lastSend }: BlockerRecord, seat: { id: string; tenure: number }) =>
    lastSend?.revision === revision && lastSend.asked?.positionId === seat.id && lastSend.asked.tenure === seat.tenure;
  /** Someone who moved up may not answer what they raised in their earlier seat. */
  const isOwnWork = (sessionId: string, record: BlockerRecord) =>
    record.sessionId === sessionId || isAuthor(sessionId, record);
  const settle = (id: string, result: BlockerResult) => {
    if (!result.ok) throw new FeedbackInputError({ message: REFUSED[result.reason].replace('{id}', id) });
    duty.request();
    changed();
  };

  return {
    get writing() {
      return writing > 0;
    },
    get revision() {
      return revision;
    },
    async raise(sessionId, requestId, { updates, ...content }) {
      const position = chart?.positionOf(sessionId);
      let key: Pick<BlockerRecord, 'sessionId' | 'requestId' | 'author'> = {
        sessionId,
        requestId,
        ...(position ? { author: { positionId: position.id, tenure: position.tenure } } : {}),
      };
      if (updates !== undefined) {
        const known = await store.get(updates);
        if (!known || !isAuthor(sessionId, known))
          throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerNotFound.replace('{id}', updates) });
        if (known.state !== 'open')
          throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerFinished.replace('{id}', updates) });
        key = known;
      } else if (options.newBlockersDisabled) {
        throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerPaused });
      }
      const record = await write(() =>
        store.raise({
          sessionId: key.sessionId,
          requestId: key.requestId,
          ...(key.author ? { author: key.author } : {}),
          ...content,
        }),
      );
      // Saved from here on. The duty reports its own failures and tries again.
      duty.request();
      await duty.idle();
      changed();
      return (await store.get(record.id)) ?? record;
    },
    open: () => store.open(),
    async closeObjective(objective) {
      const closed = await write(() => store.closeObjective(objective));
      if (closed > 0) {
        duty.request();
        changed();
      }
      return closed;
    },
    forOwner: async () =>
      (await store.open()).filter(({ revision, lastSend }) => lastSend?.revision === revision && !lastSend.asked),
    raisedBy: async (sessionId) => (await store.open()).filter((record) => isAuthor(sessionId, record)),
    async waitingFor(sessionId) {
      const open = await store.open();
      // Read the seat last, so someone replaced while this ran gets nothing.
      const seat = seatOf(sessionId);
      return seat ? open.filter((record) => isAsked(record, seat) && !isOwnWork(sessionId, record)) : [];
    },
    get: (id) => store.get(id),
    async decide(by, id, revision, decision) {
      if (by === 'owner') return settle(id, await write(() => store.decide(id, revision, 'owner', decision)));
      const { sessionId } = by;
      const seat = seatOf(sessionId);
      const record = seat && (await store.get(id));
      // Someone who was not asked learns nothing about the blocker.
      if (!seat || !record || isOwnWork(sessionId, record))
        throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerNotAsked.replace('{id}', id) });
      const stillHolds = () => {
        const current = seatOf(sessionId);
        return current?.id === seat.id && current.tenure === seat.tenure && !isOwnWork(sessionId, record);
      };
      settle(
        id,
        await write(() =>
          store.decide(id, revision, { positionId: seat.id, tenure: seat.tenure, stillHolds }, decision),
        ),
      );
    },
    async withdraw(sessionId, id, reason) {
      const positionId = chart?.positionOf(sessionId)?.id;
      settle(id, await write(() => store.withdraw(id, { sessionId, ...(positionId ? { positionId } : {}) }, reason)));
    },
    receiver: ({ author, sessionId }) => (author ? holderOf(author.positionId) : sessionId),
    undelivered: () => store.undelivered(),
    delivered: (id) => store.delivered(id),
    titleOf: (positionId) => chart?.list().find(({ id }) => id === positionId)?.title,
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    follow(followed) {
      chart = followed;
      const stopDuty = duty.follow(followed);
      const stopChart = followed.onChanged(changed);
      changed();
      return () => {
        stopChart();
        stopDuty();
        if (chart === followed) {
          chart = undefined;
          changed();
        }
      };
    },
    async dispose() {
      listeners.clear();
      duty.dispose();
      await duty.idle();
    },
  };
}
